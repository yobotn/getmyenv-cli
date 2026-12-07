import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToBase64Url, getRandomBytes, utf8Encode } from "./bytes.js";
import { assertKey, KEY_LENGTH } from "./wrap.js";

/** Digits in a handoff PIN. */
export const HANDOFF_PIN_LENGTH = 6;
const PIN_RE = new RegExp(`^\\d{${HANDOFF_PIN_LENGTH}}$`);

const INFO_KEY = "getmyenv:v2:handoff-pin:key:";
const INFO_VERIFIER = "getmyenv:v2:handoff-pin:verifier:";

/**
 * A handoff link with a PIN. The link holds a random key K after #. The PIN
 * travels another way.
 *
 * - The value is encrypted with HKDF-SHA256(K, info = "...key:" + PIN), so the
 *   link alone cannot decrypt it.
 * - The server gets a verifier, HKDF-SHA256(K, info = "...verifier:" + PIN).
 *   It stores only SHA-256 of it, and releases the ciphertext only to a request
 *   that sends the same verifier, with a few tries before it deletes the
 *   ciphertext. The verifier is a one-way function of K, so the server never
 *   learns K, the PIN or the value. Without K it cannot test PINs either.
 * - Someone who steals the link has K and can compute verifiers, but each guess
 *   costs one online try. A 6-digit PIN is too short to resist an offline
 *   search, which is why the server holds the ciphertext back until the PIN is
 *   right.
 *
 * The two info strings differ, so a verifier can never stand in for the key.
 */
export function deriveHandoffPinKeys(key: Uint8Array, pin: string): { key: Uint8Array; verifier: string } {
  assertKey(key);
  const clean = normalizeHandoffPin(pin);
  if (!clean) throw new Error("Invalid PIN");
  const salt = new Uint8Array(0);
  const derived = hkdf(sha256, key, salt, utf8Encode(INFO_KEY + clean), KEY_LENGTH);
  const verifier = hkdf(sha256, key, salt, utf8Encode(INFO_VERIFIER + clean), 32);
  return { key: derived, verifier: bytesToBase64Url(verifier) };
}

/** The PIN with spaces and dashes removed, or null when it is not 6 digits. */
export function normalizeHandoffPin(raw: string): string | null {
  const clean = raw.replace(/[\s-]/g, "");
  return PIN_RE.test(clean) ? clean : null;
}

/** A random 6-digit PIN. Rejection sampling, so every PIN is equally likely. */
export function generateHandoffPin(): string {
  const range = 10 ** HANDOFF_PIN_LENGTH;
  const limit = Math.floor(0x1_0000_0000 / range) * range;
  for (;;) {
    const b = getRandomBytes(4);
    const n = ((b[0]! << 24) >>> 0) + (b[1]! << 16) + (b[2]! << 8) + b[3]!;
    if (n < limit) return String(n % range).padStart(HANDOFF_PIN_LENGTH, "0");
  }
}
