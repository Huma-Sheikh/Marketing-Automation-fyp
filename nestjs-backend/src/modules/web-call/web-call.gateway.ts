import { Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { IncomingMessage } from 'http';
import { Socket } from 'net';
import { RawData, WebSocket, WebSocketServer } from 'ws';
import { STT_SAMPLE_RATE } from '../calling/audio/codec';
import { UtteranceDetector } from '../calling/audio/utterance-detector';
import { TwilioMediaStreamServer } from '../calling/twilio-media-stream.server';
import { WEB_CALL_MAX_DURATION_MS, WEB_CALL_WS_PATH, WebCallService } from './web-call.service';

const CLOSE_NORMAL = 1000;
const CLOSE_POLICY_VIOLATION = 1008;

/**
 * While the agent is talking, its own voice can leak from the speakers back
 * into the microphone. Browser echo cancellation removes most of it; on top of
 * that, a new caller turn only starts during playback if the caller is clearly
 * louder than the echo (RMS on the 16-bit scale).
 */
export const BARGE_IN_RMS = 1500;

/** Grace after the expected end of playback before we assume the browser finished. */
const PLAYBACK_GRACE_MS = 1500;

/**
 * Wire protocol (all JSON text frames unless noted):
 *
 *   browser → server
 *     binary                     16-bit little-endian mono PCM at 16 kHz (mic)
 *     { type: 'playback-ended' } the agent's last audio finished playing
 *     { type: 'end' }            hang up; the server replies with call-end + report
 *
 *   server → browser   (event names follow Vapi's web SDK)
 *     { type: 'call-start', callId, maxDurationSeconds }
 *     { type: 'message', role: 'assistant' | 'user', text }   final transcript line
 *     binary                     WAV of the agent's line that the last message announced
 *     { type: 'speech-start' }   caller started talking — stop playback (barge-in)
 *     { type: 'speech-end' }     caller finished a turn
 *     { type: 'status', status: 'listening' | 'thinking' | 'speaking' }
 *     { type: 'notice', message }
 *     { type: 'call-end', reason, report }
 */
interface WebCallSocketState {
  callId: string;
  detector: UtteranceDetector;
  /** True while the browser is (probably) playing agent audio. */
  agentSpeaking: boolean;
  speakingTimer?: NodeJS.Timeout;
  processing: boolean;
  pending: Int16Array | null;
  ending: boolean;
  maxTimer: NodeJS.Timeout;
  ttsWarned: boolean;
}

/**
 * Browser "web call" endpoint: the same STT → LLM → TTS loop as a phone call
 * (see TwilioMediaStreamServer), carried over a WebSocket from the user's
 * microphone instead of a telephone line.
 */
@Injectable()
export class WebCallGateway implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(WebCallGateway.name);
  private wss: WebSocketServer;
  private readonly sockets = new Map<WebSocket, WebCallSocketState>();

  constructor(
    private readonly httpAdapterHost: HttpAdapterHost,
    private readonly webCallService: WebCallService,
  ) {}

  onApplicationBootstrap() {
    const httpServer = this.httpAdapterHost.httpAdapter?.getHttpServer();
    if (!httpServer) {
      this.logger.error('No HTTP server available - web call endpoint not mounted');
      return;
    }
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });

    httpServer.on('upgrade', (req: IncomingMessage, socket: Socket, head: Buffer) => {
      let url: URL;
      try {
        url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      } catch {
        return; // the media stream server's listener deals with junk
      }
      if (url.pathname !== WEB_CALL_WS_PATH) return; // leave other paths alone

      const convo = this.webCallService.redeemTicket(url.searchParams.get('ticket'));
      this.wss.handleUpgrade(req, socket, head, ws => {
        if (!convo) {
          ws.close(CLOSE_POLICY_VIOLATION, 'invalid or expired ticket');
          return;
        }
        this.handleConnection(ws, convo.id).catch(err =>
          this.logger.error(`Web call start failed: ${err.message}`, err.stack),
        );
      });
    });
    this.logger.log(`Web call server listening on ${WEB_CALL_WS_PATH}`);
  }

  async onApplicationShutdown() {
    for (const ws of this.sockets.keys()) ws.close(CLOSE_NORMAL, 'server shutting down');
    this.sockets.clear();
    await new Promise<void>(resolve => (this.wss ? this.wss.close(() => resolve()) : resolve()));
  }

  private async handleConnection(ws: WebSocket, callId: string) {
    const state: WebCallSocketState = {
      callId,
      detector: new UtteranceDetector({ sampleRate: STT_SAMPLE_RATE }),
      agentSpeaking: false,
      processing: false,
      pending: null,
      ending: false,
      ttsWarned: false,
      maxTimer: setTimeout(() => this.end(ws, 'max-duration'), WEB_CALL_MAX_DURATION_MS),
    };
    state.maxTimer.unref?.();
    this.sockets.set(ws, state);

    ws.on('message', (raw: RawData, isBinary: boolean) => {
      if (isBinary) {
        this.handleAudio(ws, state, raw as Buffer).catch(err =>
          this.logger.error(`Web call audio error: ${err.message}`, err.stack),
        );
        return;
      }
      let msg: any;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (msg?.type === 'end') this.end(ws, 'customer-ended-call');
      else if (msg?.type === 'playback-ended') this.setAgentSpeaking(ws, state, false);
    });
    ws.on('error', err => this.logger.warn(`Web call socket error: ${err.message}`));
    ws.on('close', () => this.cleanup(ws, state, true));

    this.send(ws, { type: 'call-start', callId, maxDurationSeconds: WEB_CALL_MAX_DURATION_MS / 1000 });

    // The agent speaks first, exactly as when a lead picks up the phone.
    state.processing = true;
    try {
      this.send(ws, { type: 'status', status: 'thinking' });
      const greeting = await this.webCallService.greet(callId);
      if (greeting) await this.say(ws, state, greeting.text, greeting.audio);
    } finally {
      state.processing = false;
    }
    await this.drainPending(ws, state);
  }

  /** Raw PCM16 from the browser → utterance detection → turns. */
  private async handleAudio(ws: WebSocket, state: WebCallSocketState, data: Buffer) {
    if (state.ending) return;
    const frame = WebCallGateway.toPcm(data);
    if (!frame) return;

    // Echo guard: during playback only a clearly louder voice can open a turn.
    if (state.agentSpeaking && !state.detector.isSpeaking && WebCallGateway.rms(frame) < BARGE_IN_RMS) return;

    const wasSpeaking = state.detector.isSpeaking;
    const utterance = state.detector.push(frame);

    if (!wasSpeaking && state.detector.isSpeaking) {
      // Barge-in: the browser drops whatever agent audio it is playing.
      this.send(ws, { type: 'speech-start' });
      if (state.agentSpeaking) this.setAgentSpeaking(ws, state, false);
    }
    if (!utterance) return;
    this.send(ws, { type: 'speech-end' });

    if (state.processing) {
      state.pending = TwilioMediaStreamServer.appendAudio(state.pending, utterance);
      return;
    }
    await this.runTurns(ws, state, utterance);
  }

  /** Answers one utterance, then anything the caller said meanwhile (same rule as phone calls). */
  private async runTurns(ws: WebSocket, state: WebCallSocketState, first: Int16Array) {
    state.processing = true;
    try {
      let next: Int16Array | null = first;
      while (next && ws.readyState === WebSocket.OPEN && !state.ending) {
        this.send(ws, { type: 'status', status: 'thinking' });
        const turn = await this.webCallService.handleUtterance(state.callId, next);
        next = state.pending;
        state.pending = null;
        if (!turn) continue;
        this.send(ws, { type: 'message', role: 'user', text: turn.userText });
        // Caller already said more: skip speaking a stale reply, but keep it in
        // the transcript since it is part of the conversation history.
        if (next) this.send(ws, { type: 'message', role: 'assistant', text: turn.replyText });
        else await this.say(ws, state, turn.replyText, turn.audio);
      }
    } finally {
      state.processing = false;
      if (!state.agentSpeaking && ws.readyState === WebSocket.OPEN && !state.ending) {
        this.send(ws, { type: 'status', status: 'listening' });
      }
    }
  }

  private async drainPending(ws: WebSocket, state: WebCallSocketState) {
    const pending = state.pending;
    state.pending = null;
    if (pending && !state.processing) await this.runTurns(ws, state, pending);
  }

  /** Transcript line, then its audio. */
  private async say(ws: WebSocket, state: WebCallSocketState, text: string, audio: Buffer | null) {
    if (ws.readyState !== WebSocket.OPEN || state.ending) return;
    this.send(ws, { type: 'message', role: 'assistant', text });
    if (!audio) {
      if (!state.ttsWarned) {
        state.ttsWarned = true;
        this.send(ws, {
          type: 'notice',
          message: 'The voice service returned no audio, so the agent is shown as text only. On a real call the lead would hear silence — check the STT/TTS service.',
        });
      }
      this.send(ws, { type: 'status', status: 'listening' });
      return;
    }
    ws.send(audio, { binary: true });
    this.setAgentSpeaking(ws, state, true, WebCallGateway.wavDurationMs(audio) + PLAYBACK_GRACE_MS);
  }

  private setAgentSpeaking(ws: WebSocket, state: WebCallSocketState, speaking: boolean, forMs = 0) {
    if (state.speakingTimer) clearTimeout(state.speakingTimer);
    state.speakingTimer = undefined;
    state.agentSpeaking = speaking;
    if (speaking) {
      this.send(ws, { type: 'status', status: 'speaking' });
      // Fallback in case the browser never reports the end of playback.
      state.speakingTimer = setTimeout(() => this.setAgentSpeaking(ws, state, false), forMs);
      state.speakingTimer.unref?.();
    } else if (!state.processing && !state.ending) {
      this.send(ws, { type: 'status', status: 'listening' });
    }
  }

  /** Hang up: report what the campaign would have recorded, then close. */
  private async end(ws: WebSocket, reason: string) {
    const state = this.sockets.get(ws);
    if (!state || state.ending) return;
    state.ending = true;
    clearTimeout(state.maxTimer);
    if (state.speakingTimer) clearTimeout(state.speakingTimer);
    this.send(ws, { type: 'status', status: 'thinking' });
    let report = null;
    try {
      report = await this.webCallService.finish(state.callId);
    } catch (err) {
      this.logger.warn(`Web call report failed: ${err.message}`);
    }
    this.send(ws, { type: 'call-end', reason, report });
    ws.close(CLOSE_NORMAL, reason);
  }

  private cleanup(ws: WebSocket, state: WebCallSocketState, discard: boolean) {
    clearTimeout(state.maxTimer);
    if (state.speakingTimer) clearTimeout(state.speakingTimer);
    if (discard && !state.ending) this.webCallService.discard(state.callId);
    this.sockets.delete(ws);
  }

  private send(ws: WebSocket, payload: object) {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
  }

  // ── Audio helpers ──────────────────────────────────────────────────────────

  /** Little-endian PCM16 bytes → samples (copied, so alignment never matters). */
  static toPcm(data: Buffer): Int16Array | null {
    const samples = Math.floor(data.length / 2);
    if (samples === 0) return null;
    const out = new Int16Array(samples);
    for (let i = 0; i < samples; i++) out[i] = data.readInt16LE(i * 2);
    return out;
  }

  static rms(frame: Int16Array): number {
    if (!frame.length) return 0;
    let sum = 0;
    for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i];
    return Math.sqrt(sum / frame.length);
  }

  /** Playback length of a PCM WAV from its header (byte rate), 0 when unreadable. */
  static wavDurationMs(wav: Buffer): number {
    if (wav.length < 44 || wav.toString('ascii', 0, 4) !== 'RIFF') return 0;
    const byteRate = wav.readUInt32LE(28);
    return byteRate > 0 ? Math.round(((wav.length - 44) / byteRate) * 1000) : 0;
  }

  getActiveCount(): number {
    return this.sockets.size;
  }
}
