import { ALGORITHM, CRYPTO_FORMAT_VERSION, DEFAULT_KDF_PARAMS, KDF, SEAL } from "./types.js";
import { RECOVERY_KDF_PARAMS } from "./recovery.js";
import { HANDOFF_PIN_LENGTH } from "./handoff-pin.js";

/**
 * The protocol in one place, for SPEC.md and getmyenv.com/security/spec.
 * Every label here is a string the code binds into a ciphertext (AES-GCM
 * additional data) or into a derived key (HKDF info). vectors.test.ts encrypts
 * with these labels using the raw primitives and opens the result with the
 * package API, so a label that drifts from the code fails the build.
 */
export const CRYPTO_SPEC = {
  formatVersion: CRYPTO_FORMAT_VERSION,
  algorithms: {
    value: ALGORITHM,
    seal: SEAL,
    kdf: KDF,
    machineIdentity: "Ed25519",
  },
  /** Argon2id for the Vault password. Memory in KiB. */
  vaultKdf: DEFAULT_KDF_PARAMS,
  /** Argon2id for the recovery code, which already carries 128 random bits. */
  recoveryKdf: RECOVERY_KDF_PARAMS,
  sizes: {
    keyBytes: 32,
    nonceBytes: 12,
    saltBytes: 16,
    gcmTagBytes: 16,
    recoveryCodeBits: 128,
    handoffPinDigits: HANDOFF_PIN_LENGTH,
  },
  /** AES-GCM additional data. Changing the name, id or recipient makes decryption fail. */
  aad: {
    value: "getmyenv:v2:secret:<NAME>",
    vaultWrap: "getmyenv:v2:userkey",
    recoveryWrap: "getmyenv:v2:recoverykey",
    contextSeal: "getmyenv:v2:ctxkey:<CONTEXT_ID>:<RECIPIENT_PUBLIC_KEY>",
    collectSeal: "getmyenv:v2:collect:<REQUEST_ID>:<RECIPIENT_PUBLIC_KEY>",
    keyProofSeal: "getmyenv:v2:keyproof:<RECIPIENT_PUBLIC_KEY>",
  },
  /** HKDF-SHA256 info strings. */
  hkdfInfo: {
    seal: "getmyenv:v2:seal",
    handoffPinKey: "getmyenv:v2:handoff-pin:key:<PIN>",
    handoffPinVerifier: "getmyenv:v2:handoff-pin:verifier:<PIN>",
  },
  /** The seal's HKDF salt: the ephemeral public key, then the recipient's public key. */
  sealSalt: "ephemeralPublicKey || recipientPublicKey",
  libraries: ["@noble/ciphers", "@noble/curves", "@noble/hashes", "hash-wasm"],
} as const;

/** Fill a label's placeholders, like `label(CRYPTO_SPEC.aad.value, { NAME: "API_KEY" })`. */
export function specLabel(template: string, parts: Record<string, string | number>): string {
  return template.replace(/<([A-Z_]+)>/g, (_, key: string) => {
    const v = parts[key];
    if (v === undefined) throw new Error(`Missing ${key} for ${template}`);
    return String(v);
  });
}
