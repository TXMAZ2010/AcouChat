import { AUDIO_CONFIG } from '../constants';
import { Demodulator, demodulateRecording, modulate, type DemodulatorHandlers } from './modem';

export type MicError = 'MIC_DENIED' | 'MIC_NOT_FOUND' | 'MIC_UNSUPPORTED' | 'MIC_FAILED';

export interface ReceiverHandlers extends DemodulatorHandlers {
  onCarrier?: (active: boolean) => void;
}

const MUTE_TAIL_MS = 350; // ignore our own echo for a moment after transmitting

type AudioCtxCtor = typeof AudioContext;
const getAudioContextCtor = (): AudioCtxCtor | undefined =>
  window.AudioContext || (window as unknown as { webkitAudioContext?: AudioCtxCtor }).webkitAudioContext;

export class AudioEngine {
  private ctx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private analyser: AnalyserNode | null = null;
  private capture: AudioNode | null = null;
  private sink: GainNode | null = null;
  private demod: Demodulator | null = null;
  private handlers: ReceiverHandlers = {};
  private starting: Promise<void> | null = null;

  private txSource: AudioBufferSourceNode | null = null;
  private txDone: (() => void) | null = null;
  private txTimer: number | null = null;
  private transmitting = false;
  private muteUntil = 0;
  private needsReset = false;
  private carrier = false;

  setHandlers(h: ReceiverHandlers) { this.handlers = h; }

  isRunning() { return !!this.ctx && !!this.stream; }
  isTransmitting() { return this.transmitting; }
  getAnalyser() { return this.analyser; }
  getSampleRate() { return this.ctx?.sampleRate ?? AUDIO_CONFIG.FILE_SAMPLE_RATE; }

  /** True if someone else seems to be transmitting right now (collision avoidance). */
  isLineBusy() { return !this.transmitting && !!this.demod?.isBusy(); }

  /** Open the microphone and start listening. Throws a MicError code on failure. */
  start(): Promise<void> {
    if (this.isRunning()) return this.resume();
    if (!this.starting) {
      this.starting = this.doStart().finally(() => { this.starting = null; });
    }
    return this.starting;
  }

  private async doStart() {
    const Ctor = getAudioContextCtor();
    if (!Ctor || !navigator.mediaDevices?.getUserMedia) throw new Error('MIC_UNSUPPORTED' satisfies MicError);

    // Create and resume the context synchronously, while still inside the user's click
    // (required by Safari's autoplay policy). The browser picks the device's native rate.
    const ctx = new Ctor();
    this.ctx = ctx;
    const resumed = ctx.resume().catch(() => undefined);

    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          // Voice processing destroys steady tones, so it is disabled for the modem
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
          channelCount: 1,
        },
      });
    } catch (e) {
      this.stop();
      const name = (e as DOMException)?.name;
      if (name === 'NotAllowedError' || name === 'SecurityError') throw new Error('MIC_DENIED' satisfies MicError);
      if (name === 'NotFoundError' || name === 'OverconstrainedError') throw new Error('MIC_NOT_FOUND' satisfies MicError);
      throw new Error('MIC_FAILED' satisfies MicError);
    }

    try {
      await resumed;
      this.source = ctx.createMediaStreamSource(this.stream);
      this.analyser = ctx.createAnalyser();
      this.analyser.fftSize = 2048;
      this.analyser.smoothingTimeConstant = 0.5;
      this.source.connect(this.analyser);

      this.demod = new Demodulator(ctx.sampleRate, AUDIO_CONFIG.BIT_DURATION, {
        onFrameStart: () => this.handlers.onFrameStart?.(),
        onBit: (b) => this.handlers.onBit?.(b),
        onFrameEnd: () => this.handlers.onFrameEnd?.(),
      });

      this.sink = ctx.createGain();
      this.sink.gain.value = 0;
      this.sink.connect(ctx.destination);

      let node: AudioNode | null = null;
      if (ctx.audioWorklet && typeof AudioWorkletNode !== 'undefined') {
        try {
          await ctx.audioWorklet.addModule('/capture-worklet.js');
          const w = new AudioWorkletNode(ctx, 'acou-capture', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1 });
          w.port.onmessage = (ev: MessageEvent<Float32Array>) => this.onSamples(ev.data);
          node = w;
        } catch {
          node = null;
        }
      }
      if (!node) {
        // Fallback for browsers without AudioWorklet
        const sp = ctx.createScriptProcessor(2048, 1, 1);
        sp.onaudioprocess = (ev) => this.onSamples(new Float32Array(ev.inputBuffer.getChannelData(0)));
        node = sp;
      }
      this.capture = node;
      this.source.connect(node);
      node.connect(this.sink);
      await this.resume();
    } catch {
      this.stop();
      throw new Error('MIC_FAILED' satisfies MicError);
    }
  }

  async resume() {
    if (this.ctx && this.ctx.state !== 'running' && this.ctx.state !== 'closed') {
      try { await this.ctx.resume(); } catch { /* ignored: retried on next user gesture */ }
    }
  }

  /** Release the microphone and all audio resources. */
  stop() {
    this.stopTransmit();
    this.setCarrier(false);
    try { this.source?.disconnect(); } catch { /* already disconnected */ }
    try { this.capture?.disconnect(); } catch { /* already disconnected */ }
    if (this.capture instanceof AudioWorkletNode) this.capture.port.onmessage = null;
    this.stream?.getTracks().forEach((t) => t.stop());
    if (this.ctx && this.ctx.state !== 'closed') this.ctx.close().catch(() => undefined);
    this.ctx = null; this.stream = null; this.source = null; this.analyser = null;
    this.capture = null; this.sink = null; this.demod = null;
  }

  private setCarrier(on: boolean) {
    if (on === this.carrier) return;
    this.carrier = on;
    this.handlers.onCarrier?.(on);
  }

  private onSamples(chunk: Float32Array) {
    const d = this.demod;
    if (!d) return;
    if (this.transmitting || performance.now() < this.muteUntil) {
      this.needsReset = true;
      return;
    }
    if (this.needsReset) {
      this.needsReset = false;
      d.reset();
    }
    d.push(chunk);
    this.setCarrier(d.isReceiving());
  }

  /** Play a bit sequence through the speaker. Resolves when playback finishes or is stopped. */
  async transmit(bits: number[]): Promise<void> {
    const ctx = this.ctx;
    if (!ctx) throw new Error('AUDIO_NOT_STARTED');
    await this.resume();
    this.stopTransmit();

    const samples = modulate(bits, { sampleRate: ctx.sampleRate, tail: 0.05 });
    const buffer = ctx.createBuffer(1, samples.length, ctx.sampleRate);
    buffer.getChannelData(0).set(samples);
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(ctx.destination);

    this.transmitting = true;
    this.needsReset = true;
    this.setCarrier(false);
    this.demod?.reset();
    this.txSource = src;

    await new Promise<void>((resolve) => {
      const done = () => {
        if (this.txDone !== done) return;
        this.txDone = null;
        if (this.txTimer) { clearTimeout(this.txTimer); this.txTimer = null; }
        try { src.disconnect(); } catch { /* ignore */ }
        if (this.txSource === src) this.txSource = null;
        this.transmitting = false;
        this.muteUntil = performance.now() + MUTE_TAIL_MS;
        resolve();
      };
      this.txDone = done;
      src.onended = done;
      // Safety net in case `ended` never fires (e.g. context suspended by the OS)
      this.txTimer = window.setTimeout(done, buffer.duration * 1000 + 3000);
      src.start(ctx.currentTime + 0.05);
    });
  }

  stopTransmit() {
    const src = this.txSource;
    if (src) {
      try { src.stop(); } catch { /* not started */ }
    }
    this.txDone?.();
  }

  // ---- Files ----

  /** Render a bit sequence to a 16-bit mono WAV file. */
  generateWav(bits: number[]): Blob {
    const sr = AUDIO_CONFIG.FILE_SAMPLE_RATE;
    const samples = modulate(bits, { sampleRate: sr, leadIn: 0.3, tail: 0.5, amplitude: 0.8 });
    return encodeWav(samples, sr);
  }

  /** Decode an audio file into the frames (bit arrays) it contains. */
  async decodeFile(file: Blob, bitDuration: number, onProgress?: (p: number) => void): Promise<number[][]> {
    const samples = await this.readAudioFile(file);
    return demodulateRecording(samples.data, samples.sampleRate, bitDuration, onProgress);
  }

  private fileCache: { file: Blob; data: Float32Array; sampleRate: number } | null = null;

  private async readAudioFile(file: Blob): Promise<{ data: Float32Array; sampleRate: number }> {
    if (this.fileCache?.file === file) return this.fileCache;
    const sr = AUDIO_CONFIG.FILE_SAMPLE_RATE;
    const bytes = await file.arrayBuffer();
    let audio: AudioBuffer;
    try {
      const OfflineCtor = window.OfflineAudioContext || (window as unknown as { webkitOfflineAudioContext?: typeof OfflineAudioContext }).webkitOfflineAudioContext;
      const octx = new OfflineCtor(1, 1, sr);
      audio = await octx.decodeAudioData(bytes);
    } catch {
      throw new Error('UNREADABLE_AUDIO');
    }
    // Mix down to mono
    const data = new Float32Array(audio.length);
    for (let c = 0; c < audio.numberOfChannels; c++) {
      const ch = audio.getChannelData(c);
      for (let i = 0; i < ch.length; i++) data[i] += ch[i] / audio.numberOfChannels;
    }
    this.fileCache = { file, data, sampleRate: audio.sampleRate };
    return this.fileCache;
  }
}

function encodeWav(samples: Float32Array, sampleRate: number): Blob {
  const length = samples.length * 2 + 44;
  const view = new DataView(new ArrayBuffer(length));
  let pos = 0;
  const u32 = (d: number) => { view.setUint32(pos, d, true); pos += 4; };
  const u16 = (d: number) => { view.setUint16(pos, d, true); pos += 2; };
  u32(0x46464952); u32(length - 8); u32(0x45564157); // "RIFF" size "WAVE"
  u32(0x20746d66); u32(16); u16(1); u16(1);           // "fmt " PCM mono
  u32(sampleRate); u32(sampleRate * 2); u16(2); u16(16);
  u32(0x61746164); u32(length - 44);                  // "data"
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(pos, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    pos += 2;
  }
  return new Blob([view.buffer], { type: 'audio/wav' });
}

export const audioEngine = new AudioEngine();
