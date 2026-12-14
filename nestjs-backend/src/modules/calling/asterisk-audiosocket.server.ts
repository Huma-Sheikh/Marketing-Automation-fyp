import { Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Server, Socket, createServer } from 'net';
import { CallingService } from './calling.service';
import { TWILIO_FRAME_MS, muLawDecode } from './audio/codec';
import { UtteranceDetector } from './audio/utterance-detector';
import { TwilioMediaStreamServer } from './twilio-media-stream.server';
import {
  AUDIOSOCKET_DEFAULT_PORT,
  AudioSocketParser,
  AudioSocketType,
  encodeFrame,
  pcmToSlinFrames,
  slinToPcm,
  uuidFromBytes,
} from './asterisk-audiosocket.protocol';

/** A connection that has not identified a call we placed by now is dropped. */
const UUID_TIMEOUT_MS = 5_000;

interface AudioSocketSession {
  callId: string;
  detector: UtteranceDetector;
  playbackToken: number;
  playing: boolean;
  processing: boolean;
  pending: Int16Array | null;
  ended: boolean;
}

/**
 * TCP server Asterisk's AudioSocket() dialplan app connects to when a lead
 * answers a call placed through the tenant's SIM gateway or SIP trunk.
 *
 * The same conversation loop as the Twilio/Telnyx media stream — utterance
 * detection, barge-in, STT → LLM → TTS turns — on Asterisk's simpler framing.
 * Only call ids this backend placed (CallingService.asteriskCallInfo) are
 * accepted, so a stray connection cannot start an AI conversation.
 *
 * Binds to 127.0.0.1 by default (Asterisk on the same server). Set
 * AUDIOSOCKET_BIND_HOST=0.0.0.0 only when Asterisk runs elsewhere, and then
 * firewall the port to the Asterisk host.
 */
@Injectable()
export class AsteriskAudioSocketServer implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(AsteriskAudioSocketServer.name);
  private server: Server | null = null;
  private readonly sockets = new Set<Socket>();

  constructor(
    private readonly config: ConfigService,
    private readonly callingService: CallingService,
  ) {}

  onApplicationBootstrap() {
    const enabled = this.config.get<boolean | string>('AUDIOSOCKET_ENABLED', true);
    if (process.env.NODE_ENV === 'test' || enabled === false || enabled === 'false') return;
    const port = Number(this.config.get('AUDIOSOCKET_PORT', AUDIOSOCKET_DEFAULT_PORT));
    const host = this.config.get<string>('AUDIOSOCKET_BIND_HOST', '127.0.0.1');

    this.server = createServer(socket => this.handleConnection(socket));
    // A taken port must not take the whole API down: only the Asterisk route needs it.
    this.server.on('error', err => this.logger.warn(`AudioSocket server unavailable on ${host}:${port}: ${err.message}`));
    this.server.listen(port, host, () => this.logger.log(`AudioSocket server (Asterisk) listening on ${host}:${port}`));
  }

  async onApplicationShutdown() {
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    await new Promise<void>(resolve => (this.server ? this.server.close(() => resolve()) : resolve()));
  }

  getActiveCallCount(): number {
    return this.sockets.size;
  }

  private handleConnection(socket: Socket) {
    this.sockets.add(socket);
    socket.setNoDelay(true);
    const parser = new AudioSocketParser();
    let session: AudioSocketSession | null = null;
    let identifying = false;

    const timer = setTimeout(() => {
      if (!session) {
        this.logger.warn('AudioSocket connection sent no known call id - closing');
        socket.destroy();
      }
    }, UUID_TIMEOUT_MS);
    timer.unref?.();

    // Audio that arrives while the call id is being looked up is dropped;
    // that is a few frames of ring-back, not speech.
    socket.on('data', chunk => {
      let frames;
      try {
        frames = parser.push(chunk);
      } catch (err) {
        this.logger.warn(`Bad AudioSocket stream: ${err.message}`);
        socket.destroy();
        return;
      }
      for (const frame of frames) {
        if (frame.type === AudioSocketType.Uuid && !session && !identifying) {
          identifying = true;
          this.identify(socket, frame.payload)
            .then(s => { session = s; })
            .catch(err => {
              this.logger.error(`AudioSocket start failed: ${err.message}`);
              socket.destroy();
            });
        } else if (frame.type === AudioSocketType.Audio && session) {
          this.handleAudio(socket, session, frame.payload).catch(err =>
            this.logger.error(`AudioSocket turn failed: ${err.message}`));
        } else if (frame.type === AudioSocketType.Hangup) {
          socket.end();
        } else if (frame.type === AudioSocketType.Error) {
          this.logger.warn(`Asterisk reported an AudioSocket error (${frame.payload.toString('hex')})`);
        }
      }
    });

    socket.on('error', err => this.logger.debug(`AudioSocket socket error: ${err.message}`));
    socket.on('close', () => {
      clearTimeout(timer);
      this.sockets.delete(socket);
      if (session && !session.ended) {
        session.ended = true;
        session.playbackToken++;
        this.callingService.forgetAsteriskCall(session.callId);
        this.callingService
          .handleCallComplete(session.callId, 0)
          .catch(err => this.logger.warn(`Failed to finalise call ${session.callId}: ${err.message}`));
      }
    });
  }

  private async identify(socket: Socket, payload: Buffer): Promise<AudioSocketSession | null> {
    const callId = uuidFromBytes(payload);
    const info = callId ? await this.callingService.asteriskCallInfo(callId) : null;
    if (!callId || !info) {
      this.logger.warn(`Rejected AudioSocket connection for unknown call ${callId ?? '(bad id)'}`);
      socket.write(encodeFrame(AudioSocketType.Hangup));
      socket.end();
      return null;
    }

    const session: AudioSocketSession = {
      callId, detector: new UtteranceDetector(), playbackToken: 0,
      playing: false, processing: false, pending: null, ended: false,
    };
    this.logger.log(`Asterisk call ${callId} answered (lead ${info.leadId ?? 'n/a'})`);
    await this.callingService.registerStream(callId, info.leadId, info.campaignId);

    const greeting = await this.callingService.buildGreeting(callId);
    if (greeting) void this.play(socket, session, greeting);
    return session;
  }

  private async handleAudio(socket: Socket, session: AudioSocketSession, payload: Buffer) {
    const wasSpeaking = session.detector.isSpeaking;
    const utterance = session.detector.push(slinToPcm(payload));

    // Barge-in: stop feeding audio. Asterisk holds only a few ms, so the agent goes quiet at once.
    if (!wasSpeaking && session.detector.isSpeaking && session.playing) {
      session.playbackToken++;
      session.playing = false;
    }

    if (!utterance) return;
    if (session.processing) {
      session.pending = TwilioMediaStreamServer.appendAudio(session.pending, utterance);
      return;
    }

    session.processing = true;
    try {
      let next: Int16Array | null = utterance;
      while (next && !session.ended) {
        const response = await this.callingService.handleUtterance(session.callId, next);
        next = session.pending;
        session.pending = null;
        if (response && !next) await this.play(socket, session, response);
      }
    } finally {
      session.processing = false;
    }
  }

  /** μ-law from the TTS pipeline → slin frames, paced at real time so barge-in can cut it off. */
  private async play(socket: Socket, session: AudioSocketSession, mulaw: Buffer) {
    const token = ++session.playbackToken;
    session.playing = true;
    const frames = pcmToSlinFrames(muLawDecode(mulaw));
    const startedAt = Date.now();

    for (let i = 0; i < frames.length; i++) {
      if (token !== session.playbackToken || session.ended || socket.destroyed) return;
      socket.write(encodeFrame(AudioSocketType.Audio, frames[i]));
      const delay = startedAt + (i + 1) * TWILIO_FRAME_MS - Date.now();
      if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
    }
    if (token === session.playbackToken) session.playing = false;
  }
}
