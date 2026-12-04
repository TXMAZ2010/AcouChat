import { CRYPTO_CONFIG } from '../constants';

const subtle = () => {
  if (!globalThis.crypto?.subtle) throw new Error('CRYPTO_UNAVAILABLE');
  return globalThis.crypto.subtle;
};
const enc = new TextEncoder();

// ---- P-256 point compression (33-byte public keys halve the handshake airtime) ----
const P = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
const B = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn;

function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  let r = 1n; base %= mod;
  while (exp > 0n) {
    if (exp & 1n) r = (r * base) % mod;
    base = (base * base) % mod;
    exp >>= 1n;
  }
  return r;
}
const toBig = (b: Uint8Array) => b.reduce((acc, v) => (acc << 8n) | BigInt(v), 0n);
function toBytes32(n: bigint): Uint8Array {
  const out = new Uint8Array(32);
  for (let i = 31; i >= 0; i--) { out[i] = Number(n & 0xffn); n >>= 8n; }
  return out;
}

export function compressPoint(raw: Uint8Array): Uint8Array {
  if (raw.length !== 65 || raw[0] !== 0x04) throw new Error('BAD_KEY');
  const out = new Uint8Array(33);
  out[0] = 0x02 | (raw[64] & 1);
  out.set(raw.subarray(1, 33), 1);
  return out;
}

export function decompressPoint(c: Uint8Array): Uint8Array {
  if (c.length !== 33 || (c[0] !== 0x02 && c[0] !== 0x03)) throw new Error('BAD_KEY');
  const x = toBig(c.subarray(1));
  if (x >= P) throw new Error('BAD_KEY');
  const rhs = (((x * x) % P) * x - 3n * x + B) % P;
  const rhsPos = (rhs + P) % P;
  let y = modPow(rhsPos, (P + 1n) / 4n, P);
  if ((y * y) % P !== rhsPos) throw new Error('BAD_KEY'); // not on the curve
  if (Number(y & 1n) !== (c[0] & 1)) y = P - y;
  const out = new Uint8Array(65);
  out[0] = 0x04; out.set(c.subarray(1), 1); out.set(toBytes32(y), 33);
  return out;
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

export function bytesEqual(a: Uint8Array | null, b: Uint8Array | null): boolean {
  return !!a && !!b && a.length === b.length && compareBytes(a, b) === 0;
}

interface LiveSession {
  key: CryptoKey;
  myDir: number;
  peerDir: number;
  peerPub: Uint8Array;
  safetyCode: string;
}

export class CryptoService {
  private keyPair: CryptoKeyPair | null = null;
  private myPub: Uint8Array | null = null;
  private live: LiveSession | null = null;
  private defaultVaultKey: Promise<CryptoKey> | null = null;

  /** Start a fresh call: new ephemeral key pair (forward secrecy per call). */
  async newSession(): Promise<void> {
    this.live = null;
    this.keyPair = (await subtle().generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits'])) as CryptoKeyPair;
    this.myPub = compressPoint(new Uint8Array(await subtle().exportKey('raw', this.keyPair.publicKey)));
  }

  endSession() {
    this.live = null;
    this.keyPair = null;
    this.myPub = null;
  }

  async getPublicBytes(): Promise<Uint8Array> {
    if (!this.myPub) await this.newSession();
    return this.myPub!;
  }

  getPeerPublic(): Uint8Array | null { return this.live?.peerPub ?? null; }
  getSafetyCode(): string { return this.live?.safetyCode ?? ''; }
  hasLiveSession(): boolean { return !!this.live; }

  /** Derive the shared session key from the peer's compressed public key. */
  async deriveLiveSecret(peerCompressed: Uint8Array): Promise<void> {
    if (!this.keyPair || !this.myPub) await this.newSession();
    const myPub = this.myPub!;
    if (bytesEqual(myPub, peerCompressed)) throw new Error('SELF_ECHO');
    const peerKey = await subtle().importKey('raw', decompressPoint(peerCompressed), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
    const shared = await subtle().deriveBits({ name: 'ECDH', public: peerKey }, this.keyPair!.privateKey, 256);
    const iAmFirst = compareBytes(myPub, peerCompressed) < 0;
    const transcript = iAmFirst ? concat(myPub, peerCompressed) : concat(peerCompressed, myPub);
    const salt = new Uint8Array(await subtle().digest('SHA-256', transcript));
    const hkdfKey = await subtle().importKey('raw', shared, 'HKDF', false, ['deriveKey']);
    const key = await subtle().deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode('AcouChat v2 live session') },
      hkdfKey, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'],
    );
    const sas = new Uint8Array(await subtle().digest('SHA-256', concat(enc.encode('AcouChat SAS'), transcript)));
    const num = ((sas[0] << 16) | (sas[1] << 8) | sas[2]) % 1000000;
    const code = num.toString().padStart(6, '0');
    this.live = {
      key,
      myDir: iAmFirst ? 0 : 1,
      peerDir: iAmFirst ? 1 : 0,
      peerPub: peerCompressed.slice(),
      safetyCode: `${code.slice(0, 3)} ${code.slice(3)}`,
    };
  }

  private liveIv(dir: number, seq: number): Uint8Array {
    // Unique per direction and message counter; never reused under one session key.
    const iv = new Uint8Array(12);
    iv[0] = dir; iv[1] = 0x41; iv[2] = 0x43;
    iv[10] = (seq >> 8) & 0xff; iv[11] = seq & 0xff;
    return iv;
  }

  async encryptLive(seq: number, plaintext: Uint8Array, aad: Uint8Array): Promise<Uint8Array> {
    if (!this.live) throw new Error('NO_SESSION');
    const ct = await subtle().encrypt({ name: 'AES-GCM', iv: this.liveIv(this.live.myDir, seq), additionalData: aad }, this.live.key, plaintext);
    return new Uint8Array(ct);
  }

  async decryptLive(seq: number, ct: Uint8Array, aad: Uint8Array): Promise<Uint8Array> {
    if (!this.live) throw new Error('NO_SESSION');
    const pt = await subtle().decrypt({ name: 'AES-GCM', iv: this.liveIv(this.live.peerDir, seq), additionalData: aad }, this.live.key, ct);
    return new Uint8Array(pt);
  }

  // ---- Files ----

  /** Key used for files saved without a password (readable by anyone with AcouChat). */
  private getDefaultVaultKey(): Promise<CryptoKey> {
    if (!this.defaultVaultKey) {
      this.defaultVaultKey = (async () => {
        const material = await subtle().importKey('raw', enc.encode('AcouChat_Default_V1_System_Key'), 'PBKDF2', false, ['deriveKey']);
        return subtle().deriveKey(
          { name: 'PBKDF2', salt: enc.encode('AcouChat_Static_Salt'), iterations: 1000, hash: 'SHA-256' },
          material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'],
        );
      })();
      this.defaultVaultKey.catch(() => { this.defaultVaultKey = null; });
    }
    return this.defaultVaultKey;
  }

  async deriveVaultKey(password: string, salt: Uint8Array, iterations: number = CRYPTO_CONFIG.VAULT_ITERATIONS): Promise<CryptoKey> {
    const material = await subtle().importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveKey']);
    return subtle().deriveKey(
      { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
      material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'],
    );
  }

  async encryptFile(data: Uint8Array, key?: CryptoKey): Promise<{ iv: Uint8Array; ciphertext: Uint8Array }> {
    const k = key ?? (await this.getDefaultVaultKey());
    const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
    const ct = await subtle().encrypt({ name: 'AES-GCM', iv }, k, data);
    return { iv, ciphertext: new Uint8Array(ct) };
  }

  async decryptFile(iv: Uint8Array, ct: Uint8Array, key?: CryptoKey): Promise<Uint8Array> {
    const k = key ?? (await this.getDefaultVaultKey());
    try {
      return new Uint8Array(await subtle().decrypt({ name: 'AES-GCM', iv }, k, ct));
    } catch {
      throw new Error('INVALID_PASSWORD');
    }
  }
}

export const cryptoService = new CryptoService();
