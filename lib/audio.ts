export const INPUT_SAMPLE_RATE = 16000;
export const OUTPUT_SAMPLE_RATE = 24000;

export function downsampleBuffer(
  input: Float32Array,
  inputSampleRate: number,
  targetSampleRate = INPUT_SAMPLE_RATE,
): Float32Array {
  if (inputSampleRate === targetSampleRate || inputSampleRate <= 0) {
    return input;
  }
  if (targetSampleRate > inputSampleRate) {
    return input;
  }
  const ratio = inputSampleRate / targetSampleRate;
  const newLength = Math.floor(input.length / ratio);
  const result = new Float32Array(newLength);
  for (let i = 0; i < newLength; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(Math.floor((i + 1) * ratio), input.length);
    let sum = 0;
    let count = 0;
    for (let j = start; j < end; j++) {
      sum += input[j];
      count++;
    }
    result[i] = count > 0 ? sum / count : 0;
  }
  return result;
}

export function float32ToPcm16Base64(samples: Float32Array): string {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    const int16 = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
    view.setInt16(i * 2, int16, true);
  }

  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const slice = bytes.subarray(offset, offset + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function pcm16Base64ToFloat32(base64: string): Float32Array {
  const binary = atob(base64);
  const byteLength = binary.length - (binary.length % 2);
  const bytes = new Uint8Array(byteLength);
  for (let i = 0; i < byteLength; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  const view = new DataView(bytes.buffer);
  const sampleCount = byteLength / 2;
  const float32 = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    const int16 = view.getInt16(i * 2, true);
    float32[i] = int16 / 0x8000;
  }
  return float32;
}

export function mapMicrophoneError(err: unknown): string {
  const name =
    err && typeof err === "object" && "name" in err
      ? String((err as { name?: unknown }).name)
      : "";
  const message =
    err instanceof Error ? err.message : typeof err === "string" ? err : "";

  if (name === "NotAllowedError" || name === "PermissionDeniedError") {
    return "Microphone permission was denied. Please allow microphone access in your browser settings and try again.";
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError") {
    return "No microphone was detected. Please connect a microphone and try again.";
  }
  if (name === "NotReadableError" || name === "TrackStartError") {
    return "Your microphone is busy in another application. Close the other app and try again.";
  }
  if (name === "SecurityError") {
    return "Microphone access requires HTTPS or localhost.";
  }
  if (!err && typeof navigator !== "undefined" && !navigator.mediaDevices?.getUserMedia) {
    return "Microphone capture is not supported in this browser or requires a secure HTTPS connection.";
  }
  return (
    message ||
    (typeof navigator !== "undefined" && !navigator.mediaDevices?.getUserMedia
      ? "Microphone capture is not supported in this browser or requires a secure HTTPS connection."
      : "Unable to access your microphone.")
  );
}

export class VoiceAudioEngine {
  private inputCtx: AudioContext | null = null;
  private outputCtx: AudioContext | null = null;
  private mediaStream: MediaStream | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private processorNode: ScriptProcessorNode | null = null;
  private muteGain: GainNode | null = null;
  private activeSources = new Set<AudioBufferSourceNode>();
  private nextStartTime = 0;
  private onPlaybackChange?: (playing: boolean) => void;

  constructor(options: { onPlaybackChange?: (playing: boolean) => void } = {}) {
    this.onPlaybackChange = options.onPlaybackChange;
  }

  async startMic(
    onPcmBase64: (base64: string) => void,
    onLevel?: (level: number) => void,
  ): Promise<void> {
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      throw new Error(mapMicrophoneError(null));
    }

    try {
      this.mediaStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          sampleRate: INPUT_SAMPLE_RATE,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
    } catch (err) {
      throw new Error(mapMicrophoneError(err));
    }

    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;

    this.inputCtx = new AudioCtx({ sampleRate: INPUT_SAMPLE_RATE });
    if (this.inputCtx.state === "suspended") {
      await this.inputCtx.resume();
    }

    this.outputCtx = new AudioCtx({ sampleRate: OUTPUT_SAMPLE_RATE });
    if (this.outputCtx.state === "suspended") {
      await this.outputCtx.resume();
    }

    this.sourceNode = this.inputCtx.createMediaStreamSource(this.mediaStream);
    this.processorNode = this.inputCtx.createScriptProcessor(4096, 1, 1);
    this.muteGain = this.inputCtx.createGain();
    this.muteGain.gain.value = 0;

    this.processorNode.onaudioprocess = (event) => {
      const raw = event.inputBuffer.getChannelData(0);
      if (onLevel) {
        let sumSq = 0;
        for (let i = 0; i < raw.length; i++) {
          sumSq += raw[i] * raw[i];
        }
        const rms = Math.sqrt(sumSq / raw.length);
        onLevel(Math.min(1, rms * 6));
      }

      const actualRate = this.inputCtx?.sampleRate ?? INPUT_SAMPLE_RATE;
      const pcm16k = downsampleBuffer(raw, actualRate, INPUT_SAMPLE_RATE);
      const base64 = float32ToPcm16Base64(pcm16k);
      onPcmBase64(base64);
    };

    this.sourceNode.connect(this.processorNode);
    this.processorNode.connect(this.muteGain);
    this.muteGain.connect(this.inputCtx.destination);
  }

  playPcmChunk(base64Pcm24k: string): void {
    if (!this.outputCtx || this.outputCtx.state === "closed") {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.outputCtx = new AudioCtx({ sampleRate: OUTPUT_SAMPLE_RATE });
    }
    if (this.outputCtx.state === "suspended") {
      void this.outputCtx.resume();
    }

    const float32 = pcm16Base64ToFloat32(base64Pcm24k);
    if (float32.length === 0) return;

    const buffer = this.outputCtx.createBuffer(1, float32.length, OUTPUT_SAMPLE_RATE);
    buffer.getChannelData(0).set(float32);

    const source = this.outputCtx.createBufferSource();
    source.buffer = buffer;
    source.connect(this.outputCtx.destination);

    const now = this.outputCtx.currentTime;
    const startAt = Math.max(now + 0.02, this.nextStartTime);
    this.nextStartTime = startAt + buffer.duration;

    const wasEmpty = this.activeSources.size === 0;
    this.activeSources.add(source);
    if (wasEmpty) {
      this.onPlaybackChange?.(true);
    }

    source.onended = () => {
      this.activeSources.delete(source);
      if (this.activeSources.size === 0) {
        this.nextStartTime = 0;
        this.onPlaybackChange?.(false);
      }
    };

    source.start(startAt);
  }

  interruptPlayback(): void {
    for (const source of this.activeSources) {
      try {
        source.onended = null;
        source.stop();
        source.disconnect();
      } catch {
        // Ignore already stopped sources
      }
    }
    this.activeSources.clear();
    this.nextStartTime = 0;
    this.onPlaybackChange?.(false);
  }

  async stop(): Promise<void> {
    this.interruptPlayback();

    if (this.processorNode) {
      this.processorNode.onaudioprocess = null;
      try {
        this.processorNode.disconnect();
      } catch {
        // Ignore
      }
      this.processorNode = null;
    }

    if (this.sourceNode) {
      try {
        this.sourceNode.disconnect();
      } catch {
        // Ignore
      }
      this.sourceNode = null;
    }

    if (this.muteGain) {
      try {
        this.muteGain.disconnect();
      } catch {
        // Ignore
      }
      this.muteGain = null;
    }

    if (this.mediaStream) {
      for (const track of this.mediaStream.getTracks()) {
        track.stop();
      }
      this.mediaStream = null;
    }

    if (this.inputCtx && this.inputCtx.state !== "closed") {
      try {
        await this.inputCtx.close();
      } catch {
        // Ignore
      }
    }
    this.inputCtx = null;

    if (this.outputCtx && this.outputCtx.state !== "closed") {
      try {
        await this.outputCtx.close();
      } catch {
        // Ignore
      }
    }
    this.outputCtx = null;
  }
}
