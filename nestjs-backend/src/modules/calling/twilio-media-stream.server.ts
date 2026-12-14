import { Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { IncomingMessage } from 'http';
import { Socket } from 'net';
import { RawData, WebSocket, WebSocketServer } from 'ws';
import { CallingService } from './calling.service';
import {
  TWILIO_FRAME_MS,
  chunkMuLawFrames,
  muLawDecode,
} from './audio/codec';
import { UtteranceDetector } from './audio/utterance-detector';

/** Path Twilio and Telnyx connect to. Must match CallingService.streamUrl(). */
export const MEDIA_STREAM_PATH = '/audio-stream';

/** A socket that has not sent a valid `start` by now is closed. */
const START_TIMEOUT_MS = 15_000;

/** WebSocket close code for "policy violation" (bad/missing stream token). */
const CLOSE_POLICY_VIOLATION = 1008;

/** Who opened the stream; the two speak near-identical JSON with different field names. */
type StreamProvider = 'twilio' | 'telnyx';

interface StreamSession {
  provider: StreamProvider;
  callSid: string;
  streamSid: string;
  leadId?: string;
  campaignId?: string;
  detector: UtteranceDetector;
  /** Bumped on every barge-in/new turn so in-flight playback loops abort. */
  playbackToken: number;
  /** Set while we are streaming TTS audio, so we know when barge-in applies. */
  playing: boolean;
  /** Guards against starting a second turn while one is still being processed. */
  processing: boolean;
  /**
   * Caller speech that finished while the previous turn was still being
   * processed. It used to be dropped, losing whatever the caller said while
   * the agent was "thinking"; now it is answered as the next turn.
   */
  pending: Int16Array | null;
}

/** Caps how much queued caller audio is kept (8 kHz → 30 s). */
const MAX_PENDING_SAMPLES = 8000 * 30;

/** The parts of a `start` message we need, whichever provider sent it. */
interface StartInfo {
  provider: StreamProvider;
  callSid: string;
  streamSid: string;
  params: Record<string, string>;
}

/**
 * Twilio Media Streams and Telnyx media streaming both speak raw RFC-6455
 * WebSocket with JSON frames — NOT Socket.IO. This attaches a plain `ws`
 * server to the existing HTTP server and implements both protocols:
 *
 *   inbound  : connected, start, media, mark, dtmf, stop
 *   outbound : media, mark, clear
 *
 * Differences handled here: Twilio identifies the call in start.callSid /
 * start.streamSid with <Parameter>s in start.customParameters; Telnyx uses
 * start.call_control_id / top-level stream_id with our data base64-encoded in
 * start.client_state, and wants outbound frames without a streamSid.
 *
 * The endpoint is public, and every accepted session costs STT + LLM + TTS, so
 * a stream must present the token CallingService put in its TwiML/client_state.
 */
@Injectable()
export class TwilioMediaStreamServer implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(TwilioMediaStreamServer.name);
  private wss: WebSocketServer;
  private readonly sessions = new Map<WebSocket, StreamSession>();

  constructor(
    private readonly httpAdapterHost: HttpAdapterHost,
    private readonly callingService: CallingService,
  ) {}

  onApplicationBootstrap() {
    const httpServer = this.httpAdapterHost.httpAdapter?.getHttpServer();
    if (!httpServer) {
      this.logger.error('No HTTP server available - media stream endpoint not mounted');
      return;
    }

    // noServer + a manual upgrade handler so this coexists with the REST API on
    // one port and only claims the /audio-stream path.
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });

    httpServer.on('upgrade', (req: IncomingMessage, socket: Socket, head: Buffer) => {
      let pathname: string;
      try {
        pathname = new URL(req.url, `http://${req.headers.host || 'localhost'}`).pathname;
      } catch {
        socket.destroy();
        return;
      }
      if (pathname !== MEDIA_STREAM_PATH) return; // leave other paths alone

      this.wss.handleUpgrade(req, socket, head, ws => this.wss.emit('connection', ws, req));
    });

    this.wss.on('connection', ws => this.handleConnection(ws));
    this.logger.log(`Media stream server (Twilio + Telnyx) listening on ${MEDIA_STREAM_PATH}`);
  }

  async onApplicationShutdown() {
    for (const ws of this.sessions.keys()) ws.close();
    this.sessions.clear();
    await new Promise<void>(resolve => (this.wss ? this.wss.close(() => resolve()) : resolve()));
  }

  private handleConnection(ws: WebSocket) {
    const startTimer = setTimeout(() => {
      if (!this.sessions.has(ws)) {
        this.logger.warn('Media stream sent no valid start - closing');
        ws.close(CLOSE_POLICY_VIOLATION, 'no start');
      }
    }, START_TIMEOUT_MS);
    startTimer.unref?.();

    ws.on('message', (raw: RawData) => {
      let message: any;
      try {
        message = JSON.parse(raw.toString());
      } catch {
        this.logger.warn('Discarded non-JSON media stream frame');
        return;
      }
      this.handleMessage(ws, message).catch(err =>
        this.logger.error(`Media stream error: ${err.message}`, err.stack),
      );
    });

    ws.on('error', err => this.logger.warn(`Media stream socket error: ${err.message}`));
    ws.on('close', () => {
      clearTimeout(startTimer);
      this.handleClose(ws);
    });
  }

  private async handleMessage(ws: WebSocket, message: any) {
    switch (message.event) {
      case 'connected':
        return;
      case 'start':
        return this.handleStart(ws, message);
      case 'media':
        return this.handleMedia(ws, message);
      case 'stop':
        return this.handleStop(ws, message);
      case 'mark':
      case 'dtmf':
        return;
      case 'error':
        this.logger.warn(`Media stream provider error: ${JSON.stringify(message.payload ?? message).slice(0, 300)}`);
        return;
      default:
        this.logger.debug(`Unhandled media stream event: ${message.event}`);
    }
  }

  /** Reads a `start` message from either provider; null when it is malformed. */
  static parseStart(message: any): StartInfo | null {
    const start = message?.start ?? {};
    if (start.call_control_id) {
      let params: Record<string, string> = {};
      if (typeof start.client_state === 'string' && start.client_state) {
        try {
          const decoded = JSON.parse(Buffer.from(start.client_state, 'base64').toString('utf8'));
          if (decoded && typeof decoded === 'object') params = decoded;
        } catch { /* not ours — the token check below rejects it */ }
      }
      return {
        provider: 'telnyx',
        callSid: start.call_control_id,
        streamSid: message.stream_id ?? start.stream_id ?? '',
        params,
      };
    }
    if (start.callSid) {
      return {
        provider: 'twilio',
        callSid: start.callSid,
        streamSid: start.streamSid ?? message.streamSid,
        params: start.customParameters ?? {},
      };
    }
    return null;
  }

  private async handleStart(ws: WebSocket, message: any) {
    const info = TwilioMediaStreamServer.parseStart(message);
    if (!info) {
      ws.close(CLOSE_POLICY_VIOLATION, 'bad start');
      return;
    }
    const { leadId, campaignId, token } = info.params;
    if (!this.callingService.isValidStreamToken(token, leadId, campaignId)) {
      this.logger.warn(`Rejected media stream for ${info.callSid}: missing or invalid stream token`);
      ws.close(CLOSE_POLICY_VIOLATION, 'invalid token');
      return;
    }

    const session: StreamSession = {
      provider: info.provider,
      callSid: info.callSid,
      streamSid: info.streamSid,
      leadId,
      campaignId,
      detector: new UtteranceDetector(),
      playbackToken: 0,
      playing: false,
      processing: false,
      pending: null,
    };
    this.sessions.set(ws, session);

    this.logger.log(`${info.provider} stream started for call ${session.callSid} (lead ${session.leadId ?? 'n/a'})`);
    await this.callingService.registerStream(session.callSid, session.leadId, session.campaignId);

    const greeting = await this.callingService.buildGreeting(session.callSid);
    if (greeting) await this.play(ws, session, greeting);
  }

  private async handleMedia(ws: WebSocket, message: any) {
    const session = this.sessions.get(ws);
    const payload = message.media?.payload;
    if (!session || !payload) return;

    // Only the caller's audio should reach the recognizer. Twilio labels it
    // `inbound`; Telnyx (streaming inbound_track only) may say `inbound` or
    // `inbound_track`. Our own echoed playback is on the outbound track.
    const track = message.media?.track;
    if (typeof track === 'string' && track.includes('outbound')) return;

    const frame = muLawDecode(Buffer.from(payload, 'base64'));
    const wasSpeaking = session.detector.isSpeaking;
    const utterance = session.detector.push(frame);

    // Barge-in: the caller started talking over the agent, so stop playback
    // immediately and drop whatever the provider has already buffered.
    if (!wasSpeaking && session.detector.isSpeaking && session.playing) {
      this.stopPlayback(ws, session);
    }

    if (!utterance) return;
    if (session.processing) {
      session.pending = TwilioMediaStreamServer.appendAudio(session.pending, utterance);
      return;
    }
    await this.runTurns(ws, session, utterance);
  }

  /** Answers one utterance, then anything the caller said meanwhile. */
  private async runTurns(ws: WebSocket, session: StreamSession, first: Int16Array) {
    session.processing = true;
    try {
      let next: Int16Array | null = first;
      while (next && ws.readyState === WebSocket.OPEN) {
        const response = await this.callingService.handleUtterance(session.callSid, next);
        next = session.pending;
        session.pending = null;
        // The caller already said more: answer that instead of a stale reply.
        if (response && !next) await this.play(ws, session, response);
      }
    } finally {
      session.processing = false;
    }
  }

  static appendAudio(existing: Int16Array | null, more: Int16Array): Int16Array {
    if (!existing) return more.length > MAX_PENDING_SAMPLES ? more.slice(-MAX_PENDING_SAMPLES) : more;
    const merged = new Int16Array(existing.length + more.length);
    merged.set(existing, 0);
    merged.set(more, existing.length);
    return merged.length > MAX_PENDING_SAMPLES ? merged.slice(-MAX_PENDING_SAMPLES) : merged;
  }

  private async handleStop(ws: WebSocket, message: any) {
    const session = this.sessions.get(ws);
    if (!session) return;
    const duration = Number(message.stop?.duration ?? 0);
    await this.callingService.handleCallComplete(session.callSid, duration);
    this.sessions.delete(ws);
  }

  private handleClose(ws: WebSocket) {
    const session = this.sessions.get(ws);
    if (!session) return;
    // A dropped socket without a `stop` event still ends the call; let the
    // service settle the record so it does not sit at `initiated` forever.
    this.callingService
      .handleCallComplete(session.callSid, 0)
      .catch(err => this.logger.warn(`Failed to finalise call ${session.callSid}: ${err.message}`));
    this.sessions.delete(ws);
  }

  private stopPlayback(ws: WebSocket, session: StreamSession) {
    session.playbackToken++;
    session.playing = false;
    this.send(ws, session.provider === 'telnyx' ? { event: 'clear' } : { event: 'clear', streamSid: session.streamSid });
  }

  /** One outbound audio frame in the provider's format. */
  private mediaFrame(session: StreamSession, payload: string): object {
    return session.provider === 'telnyx'
      ? { event: 'media', media: { payload } }
      : { event: 'media', streamSid: session.streamSid, media: { payload } };
  }

  /**
   * Stream μ-law audio back in real time. Frames are paced at 20 ms because
   * the provider plays them as fast as they arrive — dumping the whole
   * utterance at once makes barge-in impossible and overruns their buffer.
   */
  private async play(ws: WebSocket, session: StreamSession, mulaw: Buffer) {
    const token = ++session.playbackToken;
    session.playing = true;

    const frames = chunkMuLawFrames(mulaw);
    const startedAt = Date.now();

    for (let i = 0; i < frames.length; i++) {
      if (token !== session.playbackToken || ws.readyState !== WebSocket.OPEN) return; // barged in or gone

      this.send(ws, this.mediaFrame(session, frames[i].toString('base64')));

      // Pace against elapsed wall-clock rather than a flat sleep, so slow
      // iterations do not accumulate drift across a long response.
      const target = startedAt + (i + 1) * TWILIO_FRAME_MS;
      const delay = target - Date.now();
      if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
    }

    if (token === session.playbackToken) {
      session.playing = false;
      const mark = { name: `turn-${token}` };
      this.send(ws, session.provider === 'telnyx'
        ? { event: 'mark', mark }
        : { event: 'mark', streamSid: session.streamSid, mark });
    }
  }

  private send(ws: WebSocket, payload: object) {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
  }

  /** Live streams held by this process — used by the dashboard. */
  getActiveStreamCount(): number {
    return this.sessions.size;
  }
}
