import { AUDIO_CONFIG, LIMITS } from '../constants';

/**
 * Pure-TypeScript BFSK modem (no Web Audio dependency) so that the exact same
 * code is used for live links, WAV files and automated tests.
 *
 * Signal layout:  [lead-in silence] [pilot tone] [bit 0] [bit 1] ... [tail silence]
 * Bits are phase-continuous FSK (MARK = 1, SPACE = 0).
 */

export interface ModulateOptions {
  sampleRate: number;
  bitDuration?: number;
  preambleDuration?: number;
  amplitude?: number;
  leadIn?: number;
  tail?: number;
}

export function modulate(bits: ArrayLike<number>, opts: ModulateOptions): Float32Array {
  const sr = opts.sampleRate;
  const bitS = Math.round((opts.bitDuration ?? AUDIO_CONFIG.BIT_DURATION) * sr);
  const pilotS = Math.round((opts.preambleDuration ?? AUDIO_CONFIG.PREAMBLE_DURATION) * sr);
  const lead = Math.round((opts.leadIn ?? 0) * sr);
  const tail = Math.round((opts.tail ?? 0) * sr);
  const amp = opts.amplitude ?? AUDIO_CONFIG.AMPLITUDE;
  const toneS = pilotS + bits.length * bitS;
  const out = new Float32Array(lead + toneS + tail);
  const ramp = Math.min(Math.round(0.01 * sr), Math.floor(toneS / 2));
  const { MARK, SPACE, PILOT } = AUDIO_CONFIG.FREQUENCIES;

  let phase = 0;
  for (let i = 0; i < toneS; i++) {
    let f: number;
    if (i < pilotS) f = PILOT;
    else f = bits[Math.floor((i - pilotS) / bitS)] ? MARK : SPACE;
    phase += (2 * Math.PI * f) / sr;
    if (phase > 2 * Math.PI) phase -= 2 * Math.PI;
    let env = 1;
    if (i < ramp) env = i / ramp;
    else if (i >= toneS - ramp) env = (toneS - i) / ramp;
    out[lead + i] = amp * env * Math.sin(phase);
  }
  return out;
}

/** Seconds needed to play `bitCount` bits including the pilot tone. */
export function transmissionSeconds(bitCount: number, bitDuration = AUDIO_CONFIG.BIT_DURATION): number {
  return AUDIO_CONFIG.PREAMBLE_DURATION + bitCount * bitDuration;
}

/**
 * Normalised tone power in [0, ~1]: share of the window's energy found at `freq`.
 * A clean sine at `freq` yields ≈1, white noise yields ≈0.
 */
function toneRatio(x: Float32Array, start: number, n: number, freq: number, sr: number, meanSq: number): number {
  if (meanSq <= 0) return 0;
  const coeff = 2 * Math.cos((2 * Math.PI * freq) / sr);
  let s1 = 0, s2 = 0;
  for (let i = 0; i < n; i++) {
    const s0 = x[start + i] + coeff * s1 - s2;
    s2 = s1;
    s1 = s0;
  }
  const power = s1 * s1 + s2 * s2 - coeff * s1 * s2;
  return (2 * power) / (n * n) / meanSq;
}

function meanSquare(x: Float32Array, start: number, n: number): number {
  let s = 0;
  for (let i = 0; i < n; i++) s += x[start + i] * x[start + i];
  return s / n;
}

/** RBJ biquad, used to band-limit the input to the modem band (≈900–2600 Hz). */
class Biquad {
  private b0: number; private b1: number; private b2: number; private a1: number; private a2: number;
  private x1 = 0; private x2 = 0; private y1 = 0; private y2 = 0;
  constructor(type: 'lowpass' | 'highpass', freq: number, sr: number, q = Math.SQRT1_2) {
    const w = (2 * Math.PI * freq) / sr;
    const cos = Math.cos(w), alpha = Math.sin(w) / (2 * q);
    const a0 = 1 + alpha;
    if (type === 'lowpass') {
      this.b0 = (1 - cos) / 2 / a0; this.b1 = (1 - cos) / a0; this.b2 = this.b0;
    } else {
      this.b0 = (1 + cos) / 2 / a0; this.b1 = -(1 + cos) / a0; this.b2 = this.b0;
    }
    this.a1 = (-2 * cos) / a0; this.a2 = (1 - alpha) / a0;
  }
  process(x: number): number {
    const y = this.b0 * x + this.b1 * this.x1 + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2;
    this.x2 = this.x1; this.x1 = x; this.y2 = this.y1; this.y1 = y;
    return y;
  }
  reset() { this.x1 = this.x2 = this.y1 = this.y2 = 0; }
}

export interface DemodulatorHandlers {
  onFrameStart?: () => void;
  onBit?: (bit: number) => void;
  onFrameEnd?: () => void;
}

type DemodState = 'search' | 'pilot' | 'data';

const MIN_ENERGY = 1e-9;          // ignore digital silence
const PILOT_RATIO = 0.3;          // min share of energy at the pilot frequency
const PILOT_MIN_SECONDS = 0.2;    // pilot must last this long before we lock
const DATA_RATIO = 0.25;          // first bit must look like a data tone
const SILENCE_RATIO = 0.1;        // below this a bit window counts as "no tone"
const MAX_FRAME_BITS = 8 * (LIMITS.MAX_PAYLOAD + 16);

/**
 * Streaming demodulator. Feed it arbitrary-sized sample chunks with `push`.
 * It locks onto the end of the pilot tone with ~4 ms precision and then samples
 * every bit at fixed sample offsets, so timing never drifts (no timers involved).
 */
export class Demodulator {
  readonly sampleRate: number;
  readonly bitS: number;
  private readonly win: number;
  private readonly hop: number;
  private readonly bitWinStart: number;
  private readonly bitWinLen: number;
  private hp: Biquad; private lp: Biquad;

  private buf = new Float32Array(0);
  private bufStart = 0; // absolute index of buf[0]
  private bufLen = 0;
  private total = 0;    // absolute number of samples pushed

  private state: DemodState = 'search';
  private pos = 0;
  private pilotCount = 0;
  private pilotLevel = 0;
  private candidateT = -1;
  private dataStart = 0;
  private bitIndex = 0;
  private silentBits = 0;
  private lastToneAt = -Infinity;

  constructor(sampleRate: number, bitDuration: number, private handlers: DemodulatorHandlers = {}) {
    this.sampleRate = sampleRate;
    this.bitS = Math.round(bitDuration * sampleRate);
    this.win = Math.round(this.bitS * 0.5);
    this.hop = Math.max(1, Math.round(sampleRate * 0.004));
    // Skip the first 20 % (room echo of the previous bit) and last 10 % of each bit
    this.bitWinStart = Math.round(this.bitS * 0.2);
    this.bitWinLen = this.bitS - this.bitWinStart - Math.round(this.bitS * 0.1);
    this.hp = new Biquad('highpass', 900, sampleRate);
    this.lp = new Biquad('lowpass', 2600, sampleRate);
  }

  setHandlers(h: DemodulatorHandlers) { this.handlers = h; }

  /** True while a transmission is being received or tones were heard very recently. */
  isBusy(): boolean {
    return this.state !== 'search' || this.pilotCount > 0 || this.total - this.lastToneAt < this.sampleRate * 0.3;
  }

  isReceiving(): boolean { return this.state !== 'search'; }

  reset() {
    if (this.state === 'data') this.handlers.onFrameEnd?.();
    this.state = 'search';
    this.bufLen = 0;
    this.bufStart = this.total;
    this.pos = this.total;
    this.pilotCount = 0;
    this.pilotLevel = 0;
    this.candidateT = -1;
    this.silentBits = 0;
    this.lastToneAt = -Infinity;
    this.hp.reset(); this.lp.reset();
  }

  /** Flush at end of a finite stream (file decoding). */
  finish() {
    if (this.state === 'data') {
      this.state = 'search';
      this.handlers.onFrameEnd?.();
    }
  }

  push(chunk: Float32Array) {
    this.append(chunk);
    this.process();
    this.compact();
  }

  private append(chunk: Float32Array) {
    const need = this.bufLen + chunk.length;
    if (need > this.buf.length) {
      const next = new Float32Array(Math.max(need, this.buf.length * 2, 8192));
      next.set(this.buf.subarray(0, this.bufLen));
      this.buf = next;
    }
    for (let i = 0; i < chunk.length; i++) {
      this.buf[this.bufLen + i] = this.lp.process(this.hp.process(chunk[i]));
    }
    this.bufLen += chunk.length;
    this.total += chunk.length;
  }

  private compact() {
    const keepFrom = this.state === 'data' ? this.dataStart + this.bitIndex * this.bitS : Math.min(this.pos, this.candidateT >= 0 ? this.candidateT : this.pos);
    const drop = Math.max(0, Math.min(keepFrom - this.bufStart, this.bufLen));
    if (drop > 0 && drop > this.buf.length / 2) {
      this.buf.copyWithin(0, drop, this.bufLen);
      this.bufLen -= drop;
      this.bufStart += drop;
    }
  }

  private has(absStart: number, n: number) { return absStart >= this.bufStart && absStart + n <= this.bufStart + this.bufLen; }

  private analyse(absStart: number, n: number) {
    const s = absStart - this.bufStart;
    const ms = meanSquare(this.buf, s, n);
    const sr = this.sampleRate;
    const { MARK, SPACE, PILOT } = AUDIO_CONFIG.FREQUENCIES;
    return {
      ms,
      p: toneRatio(this.buf, s, n, PILOT, sr, ms),
      m: toneRatio(this.buf, s, n, MARK, sr, ms),
      s: toneRatio(this.buf, s, n, SPACE, sr, ms),
    };
  }

  private process() {
    for (;;) {
      if (this.state === 'search' || this.state === 'pilot') {
        if (this.candidateT >= 0) {
          // Verify that a data tone really follows the pilot
          const ws = this.candidateT + this.bitWinStart;
          if (!this.has(ws, this.bitWinLen)) return;
          const a = this.analyse(ws, this.bitWinLen);
          const tone = Math.max(a.m, a.s);
          if (a.ms > MIN_ENERGY && tone > DATA_RATIO && tone > a.p) {
            this.state = 'data';
            this.dataStart = this.candidateT;
            this.bitIndex = 0;
            this.silentBits = 0;
            this.candidateT = -1;
            this.handlers.onFrameStart?.();
          } else {
            this.state = 'search';
            this.pilotCount = 0;
            this.candidateT = -1;
          }
          continue;
        }
        if (!this.has(this.pos, this.win)) return;
        const a = this.analyse(this.pos, this.win);
        const active = a.ms > MIN_ENERGY;
        if (active && Math.max(a.p, a.m, a.s) > PILOT_RATIO) this.lastToneAt = this.pos + this.win;

        if (this.state === 'search') {
          const pilotOk = active && a.p > PILOT_RATIO && a.p > 2 * Math.max(a.m, a.s);
          if (pilotOk) {
            this.pilotCount++;
            this.pilotLevel += (a.p - this.pilotLevel) / this.pilotCount;
            if (this.pilotCount * this.hop >= PILOT_MIN_SECONDS * this.sampleRate) this.state = 'pilot';
          } else {
            this.pilotCount = 0;
            this.pilotLevel = 0;
          }
        } else {
          // Locked on pilot: wait for its end. Within a window that straddles the
          // pilot→data edge the pilot ratio falls with the square of the pilot share,
          // so it crosses half of its level when ~70.7 % of the window is pilot.
          if (!active || a.p < 0.5 * this.pilotLevel) {
            this.candidateT = this.pos + Math.round(0.7071 * this.win);
          } else {
            this.pilotLevel = 0.95 * this.pilotLevel + 0.05 * a.p;
          }
        }
        this.pos += this.hop;
        continue;
      }

      // DATA state
      const ws = this.dataStart + this.bitIndex * this.bitS + this.bitWinStart;
      if (!this.has(ws, this.bitWinLen)) return;
      const a = this.analyse(ws, this.bitWinLen);
      const tone = Math.max(a.m, a.s);
      const bitEnd = this.dataStart + (this.bitIndex + 1) * this.bitS;
      if (a.ms > MIN_ENERGY && Math.max(tone, a.p) > PILOT_RATIO) this.lastToneAt = bitEnd;

      const newPilot = a.ms > MIN_ENERGY && a.p > PILOT_RATIO && a.p > 2 * tone;
      if (a.ms <= MIN_ENERGY || tone < SILENCE_RATIO || newPilot) this.silentBits++;
      else this.silentBits = 0;

      if (this.silentBits >= 2 || newPilot || this.bitIndex >= MAX_FRAME_BITS) {
        this.state = 'search';
        this.pilotCount = 0;
        this.pilotLevel = 0;
        this.pos = newPilot ? ws : bitEnd;
        this.handlers.onFrameEnd?.();
        continue;
      }
      this.handlers.onBit?.(a.m > a.s ? 1 : 0);
      this.bitIndex++;
    }
  }
}

/** Decode every frame contained in a finite recording. Yields to the UI periodically. */
export async function demodulateRecording(
  samples: Float32Array,
  sampleRate: number,
  bitDuration: number,
  onProgress?: (p: number) => void,
): Promise<number[][]> {
  const frames: number[][] = [];
  let current: number[] | null = null;
  const demod = new Demodulator(sampleRate, bitDuration, {
    onFrameStart: () => { current = []; },
    onBit: (b) => { current?.push(b); },
    onFrameEnd: () => { if (current && current.length) frames.push(current); current = null; },
  });
  const chunk = 16384;
  for (let i = 0; i < samples.length; i += chunk) {
    demod.push(samples.subarray(i, Math.min(samples.length, i + chunk)));
    if ((i / chunk) % 16 === 15) {
      onProgress?.(i / samples.length);
      await new Promise((r) => setTimeout(r, 0));
    }
  }
  // Pad with silence so the final bits / frame end are flushed
  demod.push(new Float32Array(demod.bitS * 3));
  demod.finish();
  onProgress?.(1);
  return frames;
}
