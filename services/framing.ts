import { AUDIO_CONFIG, LIMITS } from '../constants';

/**
 * Packet layout (bits, MSB first):
 *   SYNC(8) TYPE(8) LEN(16) PAYLOAD(LEN*8) CHECK(16) END(8)
 * CHECK is CRC-16/CCITT-FALSE over TYPE, LEN and PAYLOAD.
 * Files produced by the first version used an 8-bit XOR checksum instead
 * (legacy mode), which is still accepted when decoding files.
 */

export interface Packet {
  type: number;
  payload: Uint8Array;
}

export function crc16(bytes: ArrayLike<number>): number {
  let crc = 0xffff;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i] << 8;
    for (let b = 0; b < 8; b++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
}

function legacyChecksum(type: number, load: Uint8Array): number {
  let c = type ^ (load.length & 0xff) ^ ((load.length >> 8) & 0xff);
  for (let i = 0; i < load.length; i++) c ^= load[i];
  return c;
}

function header(type: number, load: Uint8Array): Uint8Array {
  const h = new Uint8Array(3 + load.length);
  h[0] = type; h[1] = (load.length >> 8) & 0xff; h[2] = load.length & 0xff;
  h.set(load, 3);
  return h;
}

export function encodePacket(type: number, load: Uint8Array): number[] {
  if (load.length > LIMITS.MAX_PAYLOAD) throw new Error('PAYLOAD_TOO_LARGE');
  const bits: number[] = [];
  const addByte = (b: number) => { for (let i = 7; i >= 0; i--) bits.push((b >> i) & 1); };
  const crc = crc16(header(type, load));
  addByte(AUDIO_CONFIG.SYNC_WORD);
  addByte(type);
  addByte((load.length >> 8) & 0xff);
  addByte(load.length & 0xff);
  load.forEach(addByte);
  addByte(crc >> 8);
  addByte(crc & 0xff);
  addByte(AUDIO_CONFIG.END_WORD);
  return bits;
}

/** Number of bits a packet with `payloadLength` bytes occupies. */
export function packetBits(payloadLength: number): number {
  return 8 * (payloadLength + 7);
}

function byteAt(bits: ArrayLike<number>, pos: number): number {
  let r = 0;
  for (let i = 0; i < 8; i++) r = (r << 1) | (bits[pos + i] ? 1 : 0);
  return r;
}

export type ParseResult =
  | { status: 'ok'; packet: Packet; endBit: number }
  | { status: 'more' }
  | { status: 'fail' };

/**
 * Try to parse a packet that starts within the first `searchSpan` bits.
 * Returns 'more' while a plausible packet is still incomplete.
 */
export function parsePacket(bits: ArrayLike<number>, opts: { legacy?: boolean; searchSpan?: number } = {}): ParseResult {
  const legacy = !!opts.legacy;
  const span = Math.min(opts.searchSpan ?? 24, Math.max(0, bits.length - 8));
  const checkBits = legacy ? 8 : 16;
  let needMore = bits.length < 8 + (opts.searchSpan ?? 24);

  for (let i = 0; i <= span; i++) {
    if (byteAt(bits, i) !== AUDIO_CONFIG.SYNC_WORD) continue;
    if (bits.length < i + 32) { needMore = true; continue; }
    const type = byteAt(bits, i + 8);
    const len = (byteAt(bits, i + 16) << 8) | byteAt(bits, i + 24);
    if (len > LIMITS.MAX_PAYLOAD) continue;
    const total = 32 + len * 8 + checkBits + 8;
    if (bits.length < i + total) { needMore = true; continue; }
    const payload = new Uint8Array(len);
    for (let j = 0; j < len; j++) payload[j] = byteAt(bits, i + 32 + j * 8);
    const cpos = i + 32 + len * 8;
    if (byteAt(bits, cpos + checkBits) !== AUDIO_CONFIG.END_WORD) continue;
    const ok = legacy
      ? byteAt(bits, cpos) === legacyChecksum(type, payload)
      : ((byteAt(bits, cpos) << 8) | byteAt(bits, cpos + 8)) === crc16(header(type, payload));
    if (ok) return { status: 'ok', packet: { type, payload }, endBit: i + total };
  }
  return needMore ? { status: 'more' } : { status: 'fail' };
}
