import { ALGORITHM, CONTEXT_VALUE_VERSION, CRYPTO_FORMAT_VERSION, DEFAULT_KDF_PARAMS, KDF, PROTOCOL_VERSION, SEAL } from "./types.js";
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
  formatVersion: PROTOCOL_VERSION,
  /** Seals, wraps, and values bound to the name only, keep this version field. */
  sealVersion: CRYPTO_FORMAT_VERSION,
  /** The version field of a vault value bound to its context. */
  contextValueVersion: CONTEXT_VALUE_VERSION,
  algorithms: {
    value: ALGORITHM,
    seal: SEAL,
    kdf: KDF,
    machineIdentity: "Ed25519",
    signing: "Ed25519",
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
    contextValue: "getmyenv:v3:secret\n<CONTEXT_ID>\n<KEY_VERSION>\n<NAME>",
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
    /** Salt empty, input the holder's X25519 private key, 32 bytes out: the Ed25519 seed. */
    signingKey: "getmyenv:v3:sign",
  },
  /**
   * Ed25519-signed messages, UTF-8, lines joined by \n, numbers in decimal,
   * keys in standard base64. SEALED_KEY_HASH is base64(SHA-256(the sealed key
   * as JSON with the fields version, algorithm, ephemeralPublicKey, nonce,
   * ciphertext in that order, no spaces)).
   */
  signed: {
    share: "getmyenv:v3:share\n<CONTEXT_ID>\n<KEY_VERSION>\n<RECIPIENT_PUBLIC_KEY>\n<SEALED_KEY_HASH>",
    member: "getmyenv:v3:member\n<PROJECT_ID>\n<USER_ID>\n<MEMBER_PUBLIC_KEY>",
    token: "getmyenv:v3:token\n<PROJECT_ID>\n<CONTEXT_ID>\n<TOKEN_PUBLIC_KEY>",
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
