/**
 * Asterisk AudioSocket wire format (app_audiosocket, Asterisk 18+).
 *
 * A plain TCP stream of frames:  [type: 1 byte][length: 2 bytes, big-endian][payload]
 *
 *   0x00 hangup  — no payload; either side ends the call
 *   0x01 uuid    — 16 raw bytes: the id given to AudioSocket() in the dialplan (sent first)
 *   0x03 dtmf    — 1 ASCII digit
 *   0x10 audio   — signed linear 16-bit, 8 kHz, mono, little-endian (320 bytes = 20 ms)
 *   0xff error   — optional 1-byte error code
 *
 * Audio sent back uses the same 0x10 frames; Asterisk plays them as they arrive.
 */

export const AUDIOSOCKET_DEFAULT_PORT = 9093;

export const AudioSocketType = {
  Hangup: 0x00,
  Uuid: 0x01,
  Dtmf: 0x03,
  Audio: 0x10,
  Error: 0xff,
} as const;

export interface AudioSocketFrame {
  type: number;
  payload: Buffer;
}

const HEADER_BYTES = 3;

/** 8 kHz × 20 ms. */
export const AUDIOSOCKET_FRAME_SAMPLES = 160;

/** Frames larger than this are not audio from a sane peer — drop the connection. */
export const MAX_AUDIOSOCKET_PAYLOAD = 16 * 1024;

export function encodeFrame(type: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  const header = Buffer.alloc(HEADER_BYTES);
  header.writeUInt8(type, 0);
  header.writeUInt16BE(payload.length, 1);
  return Buffer.concat([header, payload]);
}

/**
 * Reassembles frames from TCP chunks (a frame can be split across chunks,
 * or several can arrive in one). Throws on an oversized frame.
 */
export class AudioSocketParser {
  private buffered: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): AudioSocketFrame[] {
    this.buffered = this.buffered.length ? Buffer.concat([this.buffered, chunk]) : chunk;
    const frames: AudioSocketFrame[] = [];
    while (this.buffered.length >= HEADER_BYTES) {
      const length = this.buffered.readUInt16BE(1);
      if (length > MAX_AUDIOSOCKET_PAYLOAD) throw new Error(`AudioSocket frame too large (${length} bytes)`);
      if (this.buffered.length < HEADER_BYTES + length) break;
      frames.push({
        type: this.buffered.readUInt8(0),
        payload: Buffer.from(this.buffered.subarray(HEADER_BYTES, HEADER_BYTES + length)),
      });
      this.buffered = this.buffered.subarray(HEADER_BYTES + length);
    }
    return frames;
  }
}

/** 16 raw bytes → the canonical 8-4-4-4-12 lowercase UUID string. */
export function uuidFromBytes(bytes: Buffer): string | null {
  if (bytes.length !== 16) return null;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Little-endian slin bytes → samples (copies, so odd buffer offsets are safe). */
export function slinToPcm(bytes: Buffer): Int16Array {
  const out = new Int16Array(Math.floor(bytes.length / 2));
  for (let i = 0; i < out.length; i++) out[i] = bytes.readInt16LE(i * 2);
  return out;
}

/** Samples → 20 ms little-endian slin payloads, the last one padded with silence. */
export function pcmToSlinFrames(pcm: Int16Array): Buffer[] {
  const frames: Buffer[] = [];
  for (let start = 0; start < pcm.length; start += AUDIOSOCKET_FRAME_SAMPLES) {
    const frame = Buffer.alloc(AUDIOSOCKET_FRAME_SAMPLES * 2);
    const end = Math.min(start + AUDIOSOCKET_FRAME_SAMPLES, pcm.length);
    for (let i = start; i < end; i++) frame.writeInt16LE(pcm[i], (i - start) * 2);
    frames.push(frame);
  }
  return frames;
}
