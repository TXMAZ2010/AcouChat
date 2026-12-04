import { AUDIO_CONFIG, CRYPTO_CONFIG, LIMITS } from '../constants';
import { PacketType, type Activity, type NoticeCode, type ProtocolSnapshot } from '../types';
import { audioEngine } from './audioEngine';
import { bytesEqual, cryptoService } from './cryptoService';
import { encodePacket, packetBits, parsePacket, type Packet } from './framing';
import { transmissionSeconds } from './modem';

export type ProtocolEvent =
  | { type: 'message'; id: string; text: string; timestamp: number }
  | { type: 'delivery'; id: string; status: 'delivered' | 'failed' }
  | { type: 'notice'; code: NoticeCode };

export interface LiveSnapshot extends ProtocolSnapshot {
  /** Start/end timestamps (ms) of our current transmission, for progress display. */
  txStartedAt: number | null;
  txEndsAt: number | null;
}

const RESPONSE_DELAY_MS = 600;   // pause before answering, lets the peer's speaker/mic settle
const REPLY_START_MS = 4500;     // reply must start within this time after we finish sending
const REPLY_GAP_MS = 2500;       // after the peer's carrier stops, wait this long for the packet
const HANDSHAKE_ATTEMPTS = 3;
const MESSAGE_ATTEMPTS = 3;
const MAX_BUSY_WAIT_MS = 20000;

const enc = new TextEncoder();
const dec = new TextDecoder();
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const newId = () =>
  globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

export function utf8Length(text: string) { return enc.encode(text).length; }

/** Cut a string so that its UTF-8 encoding fits in `maxBytes` without splitting characters. */
export function truncateUtf8(text: string, maxBytes: number): string {
  let out = '';
  let used = 0;
  for (const ch of text) {
    const n = enc.encode(ch).length;
    if (used + n > maxBytes) break;
    out += ch;
    used += n;
  }
  return out;
}

function cleanName(raw: string): string {
  // eslint-disable-next-line no-control-regex
  return raw.replace(/[\u0000-\u001f\u007f‎‏‪-‮⁦-⁩]/g, '').trim();
}

/** Estimated airtime in seconds of a live chat message with `bytes` UTF-8 bytes. */
export function estimateMessageSeconds(bytes: number) {
  return transmissionSeconds(packetBits(2 + bytes + 16));
}

/** Estimated airtime in seconds of a WAV file message. */
export function estimateFileSeconds(textBytes: number, senderBytes: number) {
  return transmissionSeconds(packetBits(1 + 16 + 1 + senderBytes + 12 + textBytes + 16)) + 0.8;
}

interface OutboxItem { seq: number; bits: number[] }

const initialSnapshot: LiveSnapshot = {
  link: 'offline', activity: 'idle', carrier: false, peerName: '', safetyCode: '',
  connectedAt: null, txStartedAt: null, txEndsAt: null,
};

export class ProtocolService {
  private snap: LiveSnapshot = initialSnapshot;
  private listeners = new Set<(s: LiveSnapshot) => void>();
  private eventListeners = new Set<(e: ProtocolEvent) => void>();
  private userName = '';
  /** Incremented on every online/offline/link change; stale async work checks it and stops. */
  private generation = 0;

  private rxBits: number[] | null = null;
  private rxHandled = false;

  private mySeq = 0;
  private seenPeerSeqs = new Set<number>();
  private outbox = new Map<string, OutboxItem>();
  private ackedSeqs = new Set<number>();

  private txLock: Promise<void> = Promise.resolve();
  private jobQueue: Promise<void> = Promise.resolve();

  constructor() {
    audioEngine.setHandlers({
      onFrameStart: () => { this.rxBits = []; this.rxHandled = false; },
      onBit: (b) => this.onBit(b),
      onFrameEnd: () => this.onFrameEnd(),
      onCarrier: (on) => this.set({ carrier: on }),
    });
  }

  // ---------- state & events ----------

  getSnapshot() { return this.snap; }

  subscribe(fn: (s: LiveSnapshot) => void) {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  onEvent(fn: (e: ProtocolEvent) => void) {
    this.eventListeners.add(fn);
    return () => { this.eventListeners.delete(fn); };
  }

  private set(patch: Partial<LiveSnapshot>) {
    this.snap = { ...this.snap, ...patch };
    this.listeners.forEach((l) => l(this.snap));
  }

  private emit(e: ProtocolEvent) { this.eventListeners.forEach((l) => l(e)); }

  // ---------- receiving ----------

  private onBit(bit: number) {
    if (!this.rxBits || this.rxHandled) return;
    this.rxBits.push(bit);
    const res = parsePacket(this.rxBits);
    if (res.status === 'ok') {
      this.rxHandled = true;
      void this.handlePacket(res.packet);
    } else if (res.status === 'fail') {
      this.rxHandled = true;
    }
  }

  private onFrameEnd() {
    this.rxBits = null;
    this.rxHandled = false;
  }

  private async handlePacket({ type, payload }: Packet) {
    const g = this.generation;
    try {
      switch (type) {
        case PacketType.HANDSHAKE_INIT: {
          if (this.snap.link === 'offline' || payload.length < 33) return;
          const pub = payload.slice(0, 33);
          if (this.snap.link === 'connected') {
            // The peer did not hear our response: answer again (same peer only)
            if (bytesEqual(cryptoService.getPeerPublic(), pub)) await this.sendHandshakeResp(g);
            return;
          }
          await cryptoService.deriveLiveSecret(pub);
          if (g !== this.generation) return;
          this.establish(this.decodeName(payload.slice(33)));
          await this.sendHandshakeResp(this.generation);
          return;
        }
        case PacketType.HANDSHAKE_RESP: {
          if (this.snap.link !== 'handshake' || payload.length < 33) return;
          await cryptoService.deriveLiveSecret(payload.slice(0, 33));
          if (g !== this.generation || this.snap.link !== 'handshake') return;
          this.establish(this.decodeName(payload.slice(33)));
          return;
        }
        case PacketType.DATA_MSG: {
          if (this.snap.link !== 'connected' || payload.length < 2 + 16) return;
          const seq = (payload[0] << 8) | payload[1];
          let text: string;
          try {
            text = dec.decode(await cryptoService.decryptLive(seq, payload.slice(2), new Uint8Array([type])));
          } catch {
            return; // not for us / corrupted
          }
          if (g !== this.generation) return;
          if (!this.seenPeerSeqs.has(seq)) {
            this.seenPeerSeqs.add(seq);
            this.emit({ type: 'message', id: newId(), text, timestamp: Date.now() });
          }
          await sleep(RESPONSE_DELAY_MS);
          await this.transmit(encodePacket(PacketType.ACK, payload.slice(0, 2)), g, 'responding');
          return;
        }
        case PacketType.ACK: {
          if (this.snap.link !== 'connected' || payload.length !== 2) return;
          this.ackedSeqs.add((payload[0] << 8) | payload[1]);
          return;
        }
        case PacketType.DISCONNECT: {
          if (this.snap.link !== 'connected') return;
          await this.resetLink();
          this.emit({ type: 'notice', code: 'PEER_DISCONNECTED' });
          return;
        }
      }
    } catch (e) {
      console.warn('AcouChat: could not process packet', e);
    }
  }

  private decodeName(bytes: Uint8Array) {
    return cleanName(dec.decode(bytes)).slice(0, 32);
  }

  private establish(peerName: string) {
    this.generation++;
    this.mySeq = 0;
    this.seenPeerSeqs.clear();
    this.ackedSeqs.clear();
    this.outbox.clear();
    this.set({
      link: 'connected',
      peerName,
      safetyCode: cryptoService.getSafetyCode(),
      connectedAt: Date.now(),
    });
    this.emit({ type: 'notice', code: 'LINK_ESTABLISHED' });
  }

  /** Back to "waiting" with a brand-new key pair (after the peer hung up). */
  private async resetLink() {
    this.generation++;
    audioEngine.stopTransmit();
    this.outbox.clear();
    this.ackedSeqs.clear();
    await cryptoService.newSession();
    this.set({ link: 'waiting', activity: 'idle', peerName: '', safetyCode: '', connectedAt: null, txStartedAt: null, txEndsAt: null });
  }

  // ---------- transmitting ----------

  /** Serialises access to the speaker. Returns false if the work became stale. */
  private transmit(bits: number[], g: number, activity: Activity): Promise<boolean> {
    const run = async () => {
      if (g !== this.generation || !audioEngine.isRunning()) return false;
      const now = Date.now();
      this.set({ activity, txStartedAt: now, txEndsAt: now + transmissionSeconds(bits.length) * 1000 + 100 });
      try {
        await audioEngine.transmit(bits);
      } finally {
        if (g === this.generation && this.snap.activity === activity) this.set({ activity: 'idle', txStartedAt: null, txEndsAt: null });
      }
      return g === this.generation;
    };
    const p = this.txLock.then(run, run);
    this.txLock = p.then(() => undefined, () => undefined);
    return p;
  }

  private enqueue(job: () => Promise<void>) {
    const p = this.jobQueue.then(job, job);
    this.jobQueue = p.catch((e) => console.warn('AcouChat:', e));
    return this.jobQueue;
  }

  private async waitForClearLine(g: number) {
    const start = Date.now();
    while (g === this.generation && audioEngine.isLineBusy() && Date.now() - start < MAX_BUSY_WAIT_MS) {
      this.set({ activity: 'lineBusy' });
      await sleep(500 + Math.random() * 900);
    }
    if (g === this.generation && this.snap.activity === 'lineBusy') this.set({ activity: 'idle' });
  }

  /**
   * Wait for `done()` to become true. Gives up if no reply starts in time,
   * but keeps waiting as long as a reply is actually being received.
   */
  private async waitForReply(g: number, done: () => boolean) {
    let deadline = Date.now() + RESPONSE_DELAY_MS + REPLY_START_MS;
    while (g === this.generation) {
      if (done()) return true;
      if (this.snap.carrier) deadline = Math.max(deadline, Date.now() + REPLY_GAP_MS);
      if (Date.now() > deadline) return false;
      await sleep(150);
    }
    return false;
  }

  private async handshakePayload() {
    const pub = await cryptoService.getPublicBytes();
    const name = enc.encode(truncateUtf8(this.userName, LIMITS.MAX_NAME_BYTES));
    const load = new Uint8Array(pub.length + name.length);
    load.set(pub); load.set(name, pub.length);
    return load;
  }

  private async sendHandshakeResp(g: number) {
    await sleep(RESPONSE_DELAY_MS);
    await this.transmit(encodePacket(PacketType.HANDSHAKE_RESP, await this.handshakePayload()), g, 'responding');
  }

  // ---------- public API ----------

  /** Open the microphone and wait for a peer. Throws MicError codes. */
  async goOnline(name: string) {
    const clean = cleanName(name);
    if (!clean) throw new Error('NAME_REQUIRED');
    this.userName = truncateUtf8(clean, LIMITS.MAX_NAME_BYTES);
    this.generation++;
    await audioEngine.start();
    await cryptoService.newSession();
    this.set({ ...initialSnapshot, link: 'waiting' });
  }

  /** Call the peer (sends our public key and waits for theirs). */
  startHandshake() {
    if (this.snap.link !== 'waiting') return;
    this.generation++;
    const g = this.generation;
    this.set({ link: 'handshake' });
    void this.enqueue(async () => {
      const payload = await this.handshakePayload();
      const bits = encodePacket(PacketType.HANDSHAKE_INIT, payload);
      for (let attempt = 0; attempt < HANDSHAKE_ATTEMPTS; attempt++) {
        await this.waitForClearLine(g);
        if (g !== this.generation) return;
        if (!(await this.transmit(bits, g, 'sending'))) return;
        if (await this.waitForReply(g, () => this.snap.link === 'connected')) return;
      }
      if (g === this.generation && this.snap.link === 'handshake') {
        this.generation++;
        this.set({ link: 'waiting', activity: 'idle' });
        this.emit({ type: 'notice', code: 'NO_RESPONSE' });
      }
    });
  }

  /** Stop calling before the peer answered. */
  cancelHandshake() {
    if (this.snap.link !== 'handshake') return;
    this.generation++;
    audioEngine.stopTransmit();
    this.set({ link: 'waiting', activity: 'idle', txStartedAt: null, txEndsAt: null });
  }

  /** Encrypt and send a message. Returns the local message id; delivery is reported via events. */
  async sendMessage(text: string): Promise<string> {
    if (this.snap.link !== 'connected') throw new Error('NOT_CONNECTED');
    const bytes = enc.encode(text);
    if (!bytes.length) throw new Error('EMPTY');
    if (bytes.length > LIMITS.MAX_LIVE_MESSAGE_BYTES) throw new Error('TOO_LONG');
    const g = this.generation;
    const seq = this.mySeq = (this.mySeq + 1) & 0xffff;
    const ct = await cryptoService.encryptLive(seq, bytes, new Uint8Array([PacketType.DATA_MSG]));
    const load = new Uint8Array(2 + ct.length);
    load[0] = seq >> 8; load[1] = seq & 0xff; load.set(ct, 2);
    const id = newId();
    this.outbox.set(id, { seq, bits: encodePacket(PacketType.DATA_MSG, load) });
    if (g === this.generation) void this.enqueue(() => this.deliver(id, g));
    return id;
  }

  /** Try again to deliver a message that failed. */
  resend(id: string) {
    if (!this.outbox.has(id) || this.snap.link !== 'connected') return false;
    const g = this.generation;
    void this.enqueue(() => this.deliver(id, g));
    return true;
  }

  private async deliver(id: string, g: number) {
    const item = this.outbox.get(id);
    if (!item || g !== this.generation) return;
    for (let attempt = 0; attempt < MESSAGE_ATTEMPTS; attempt++) {
      if (this.ackedSeqs.has(item.seq)) break;
      await this.waitForClearLine(g);
      if (g !== this.generation) return;
      if (!(await this.transmit(item.bits, g, 'sending'))) return;
      this.set({ activity: 'awaitingAck' });
      const ok = await this.waitForReply(g, () => this.ackedSeqs.has(item.seq));
      if (g !== this.generation) return;
      this.set({ activity: 'idle' });
      if (ok) break;
    }
    if (g !== this.generation) return;
    if (this.ackedSeqs.has(item.seq)) {
      this.outbox.delete(id);
      this.emit({ type: 'delivery', id, status: 'delivered' });
    } else {
      this.emit({ type: 'delivery', id, status: 'failed' });
    }
  }

  /** Hang up: tells the peer (if connected), then releases the microphone. */
  async goOffline() {
    if (this.snap.activity === 'disconnecting') {
      // Second press: skip the goodbye and stop immediately
      audioEngine.stopTransmit();
      return;
    }
    const wasConnected = this.snap.link === 'connected';
    this.generation++;
    const g = this.generation;
    audioEngine.stopTransmit();
    if (wasConnected && audioEngine.isRunning()) {
      await this.transmit(encodePacket(PacketType.DISCONNECT, new Uint8Array(0)), g, 'disconnecting').catch(() => false);
    }
    if (g === this.generation) this.generation++;
    audioEngine.stop();
    cryptoService.endSession();
    this.outbox.clear();
    this.ackedSeqs.clear();
    this.seenPeerSeqs.clear();
    this.rxBits = null;
    this.set({ ...initialSnapshot });
  }

  // ---------- files ----------

  async createVaultFile(text: string, sender: string, password?: string): Promise<Blob> {
    const textBytes = enc.encode(text);
    if (!textBytes.length) throw new Error('EMPTY');
    if (textBytes.length > LIMITS.MAX_FILE_MESSAGE_BYTES) throw new Error('TOO_LONG');
    const snd = enc.encode(truncateUtf8(cleanName(sender), LIMITS.MAX_FILE_SENDER_BYTES));
    const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
    const key = password ? await cryptoService.deriveVaultKey(password, salt, CRYPTO_CONFIG.VAULT_ITERATIONS) : undefined;
    const { iv, ciphertext } = await cryptoService.encryptFile(textBytes, key);
    const load = new Uint8Array(1 + 16 + 1 + snd.length + 12 + ciphertext.length);
    load[0] = 0x02 | (password ? 0x01 : 0); // bit0: password, bit1: current KDF strength
    load.set(salt, 1);
    load[17] = snd.length;
    load.set(snd, 18);
    load.set(iv, 18 + snd.length);
    load.set(ciphertext, 30 + snd.length);
    return audioEngine.generateWav(encodePacket(PacketType.VAULT_ENTRY, load));
  }

  /** Find a message container in an audio file. Throws UNREADABLE_AUDIO or NO_DATA. */
  async readVaultFile(file: Blob, onProgress?: (p: number) => void): Promise<VaultContainer> {
    const modes = [
      { bitDuration: AUDIO_CONFIG.BIT_DURATION, legacy: false },
      { bitDuration: AUDIO_CONFIG.LEGACY_BIT_DURATION, legacy: true },
    ];
    for (let m = 0; m < modes.length; m++) {
      const mode = modes[m];
      const frames = await audioEngine.decodeFile(file, mode.bitDuration, (p) => onProgress?.((m + p) / modes.length));
      for (const frame of frames) {
        const res = parsePacket(frame, { legacy: mode.legacy, searchSpan: 64 });
        if (res.status === 'ok' && res.packet.type === PacketType.VAULT_ENTRY && res.packet.payload.length >= 1 + 16 + 1 + 12 + 16) {
          const load = res.packet.payload;
          const sLen = load[17];
          if (18 + sLen + 12 + 16 > load.length) continue;
          const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', load));
          return {
            id: Array.from(digest.slice(0, 12), (b) => b.toString(16).padStart(2, '0')).join(''),
            hasPassword: (load[0] & 0x01) === 0x01,
            iterations: load[0] & 0x02 ? CRYPTO_CONFIG.VAULT_ITERATIONS : CRYPTO_CONFIG.LEGACY_VAULT_ITERATIONS,
            salt: load.slice(1, 17),
            sender: this.decodeName(load.slice(18, 18 + sLen)),
            iv: load.slice(18 + sLen, 30 + sLen),
            ciphertext: load.slice(30 + sLen),
          };
        }
      }
    }
    throw new Error('NO_DATA');
  }

  /** Decrypt a container. Throws PASSWORD_REQUIRED or INVALID_PASSWORD. */
  async openVault(c: VaultContainer, password?: string): Promise<{ text: string; sender: string }> {
    if (c.hasPassword && !password) throw new Error('PASSWORD_REQUIRED');
    const key = c.hasPassword ? await cryptoService.deriveVaultKey(password!, c.salt, c.iterations) : undefined;
    const pt = await cryptoService.decryptFile(c.iv, c.ciphertext, key);
    return { text: dec.decode(pt), sender: c.sender };
  }
}

export interface VaultContainer {
  id: string;
  hasPassword: boolean;
  iterations: number;
  salt: Uint8Array;
  sender: string;
  iv: Uint8Array;
  ciphertext: Uint8Array;
}

export const protocolService = new ProtocolService();
