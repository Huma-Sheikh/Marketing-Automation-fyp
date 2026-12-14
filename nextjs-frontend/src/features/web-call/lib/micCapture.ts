/** Sample rate the backend's speech recogniser expects. */
export const TARGET_SAMPLE_RATE = 16000;

/**
 * AudioWorklet that turns the mic (usually 44.1/48 kHz float) into 16 kHz
 * PCM16 chunks of ~40 ms, plus a level reading for the visualiser. Loaded from
 * a Blob URL so no extra file has to be served.
 */
const WORKLET_SOURCE = `
class PcmCapture extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.ratio = sampleRate / ${TARGET_SAMPLE_RATE};
    this.chunk = new Int16Array(640);
    this.filled = 0;
    this.acc = 0;
    this.accCount = 0;
    this.pos = 0;
    this.sumSquares = 0;
  }
  process(inputs) {
    const input = inputs[0] && inputs[0][0];
    if (!input) return true;
    for (let i = 0; i < input.length; i++) {
      // Box-filter downsample: average the input samples that fall into one output sample.
      this.acc += input[i];
      this.accCount++;
      this.pos += 1;
      if (this.pos >= this.ratio) {
        this.pos -= this.ratio;
        const v = Math.max(-1, Math.min(1, this.acc / this.accCount));
        this.acc = 0;
        this.accCount = 0;
        const s = v < 0 ? v * 0x8000 : v * 0x7fff;
        this.chunk[this.filled++] = s;
        this.sumSquares += v * v;
        if (this.filled === this.chunk.length) {
          const level = Math.sqrt(this.sumSquares / this.chunk.length);
          const buf = this.chunk.buffer;
          this.port.postMessage({ pcm: buf, level }, [buf]);
          this.chunk = new Int16Array(640);
          this.filled = 0;
          this.sumSquares = 0;
        }
      }
    }
    return true;
  }
}
registerProcessor("pcm-capture", PcmCapture);
`;

export type MicCapture = {
  stream: MediaStream;
  node: AudioWorkletNode;
  stop: () => void;
};

/** Ask for the microphone with echo cancellation, so the agent's voice is not heard back as the caller. */
export async function requestMicrophone(): Promise<MediaStream> {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error("This browser cannot access a microphone. Use a recent Chrome, Edge, Firefox or Safari over https or localhost.");
  }
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    });
  } catch (e: any) {
    if (e?.name === "NotAllowedError") throw new Error("Microphone access was blocked. Allow it in the address bar, then try again.");
    if (e?.name === "NotFoundError") throw new Error("No microphone was found. Plug one in and try again.");
    throw new Error("Could not open the microphone.");
  }
}

/** Pipe the mic into the worklet; `onChunk` gets 16 kHz PCM16 buffers and a 0–1 level. */
export async function startMicCapture(
  ctx: AudioContext,
  stream: MediaStream,
  onChunk: (pcm: ArrayBuffer, level: number) => void,
): Promise<MicCapture> {
  const url = URL.createObjectURL(new Blob([WORKLET_SOURCE], { type: "application/javascript" }));
  try {
    await ctx.audioWorklet.addModule(url);
  } finally {
    URL.revokeObjectURL(url);
  }
  const source = ctx.createMediaStreamSource(stream);
  const node = new AudioWorkletNode(ctx, "pcm-capture", { numberOfInputs: 1, numberOfOutputs: 0 });
  node.port.onmessage = (e) => onChunk(e.data.pcm, e.data.level);
  source.connect(node);
  return {
    stream,
    node,
    stop: () => {
      node.port.onmessage = null;
      try { source.disconnect(); node.disconnect(); } catch { /* already gone */ }
      stream.getTracks().forEach((t) => t.stop());
    },
  };
}
