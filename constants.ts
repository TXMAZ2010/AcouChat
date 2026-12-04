export const AUDIO_CONFIG = {
  FREQUENCIES: {
    MARK: 2200,  // Binary 1
    SPACE: 1200, // Binary 0
    PILOT: 1700, // Preamble tone used to detect a transmission and lock the bit clock
  },
  /** Seconds per bit for live links and newly created files (12.5 bit/s). */
  BIT_DURATION: 0.08,
  /** Bit duration used by files created with the first version of AcouChat. */
  LEGACY_BIT_DURATION: 0.15,
  /** Length of the pilot tone that precedes every transmission. */
  PREAMBLE_DURATION: 0.8,
  /** Output amplitude (0..1). */
  AMPLITUDE: 0.7,
  /** Sample rate used when rendering WAV files. */
  FILE_SAMPLE_RATE: 44100,
  SYNC_WORD: 0xab, // 10101011
  END_WORD: 0xfe,
};

export const LIMITS = {
  /** Maximum UTF-8 bytes of a live chat message. */
  MAX_LIVE_MESSAGE_BYTES: 200,
  /** Maximum UTF-8 bytes of a display name. */
  MAX_NAME_BYTES: 32,
  /** Maximum UTF-8 bytes of a message stored in a WAV file. */
  MAX_FILE_MESSAGE_BYTES: 4000,
  /** Maximum UTF-8 bytes of a sender name stored in a WAV file. */
  MAX_FILE_SENDER_BYTES: 64,
  /** Hard cap on any packet payload. */
  MAX_PAYLOAD: 8192,
};

export const CRYPTO_CONFIG = {
  /** PBKDF2 iterations for password-protected files (current format). */
  VAULT_ITERATIONS: 310000,
  /** PBKDF2 iterations used by files from the first version. */
  LEGACY_VAULT_ITERATIONS: 10000,
};
