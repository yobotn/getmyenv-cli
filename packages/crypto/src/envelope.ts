import { x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import {
  ALGORITHM,
  CONTEXT_VALUE_VERSION,
  CRYPTO_FORMAT_VERSION,
  DEFAULT_KDF_PARAMS,
  KDF,
  SEAL,
  type EncryptedSecretPayload,
  type SealedKey,
  type WrappedPrivateKey,
} from "./types.js";
import {
  base64ToBytes,
  base64UrlToBytes,
  bytesToBase64,
  bytesToBase64Url,
  utf8Decode,
  utf8Encode,
} from "./bytes.js";
import { assertKdfParams } from "./kdf.js";
import {
  aesGcmDecrypt,
  aesGcmEncrypt,
  assertKey,
  KEY_LENGTH,
  unwrapKeyWith,
  wipe,
  wrapKeyWith,
} from "./wrap.js";

export { wipe };

const AAD_USER_KEY = "getmyenv:v2:userkey";
const HKDF_INFO_SEAL = "getmyenv:v2:seal";

/** A fresh X25519 keypair. Used for server tokens and guest projects. */
export function generateKeypair(): { publicKey: string; privateKey: Uint8Array } {
  const privateKey = x25519.utils.randomSecretKey();
  return { publicKey: publicKeyFromPrivate(privateKey), privateKey };
}

export function publicKeyFromPrivate(privateKey: Uint8Array): string {
  assertKey(privateKey);
  return bytesToBase64(x25519.getPublicKey(privateKey));
}

/**
 * Short, comparable form of a public key: the first 10 bytes of its SHA-256,
 * as five groups of four hex digits. Two people compare it out of band.
 */
export function publicKeyFingerprint(publicKey: string): string {
  const bytes = base64ToBytes(publicKey);
  assertKey(bytes);
  const hex = Array.from(sha256(bytes).subarray(0, 10), (b) => b.toString(16).padStart(2, "0")).join("");
  return hex.toUpperCase().match(/.{4}/g)!.join(" ");
}

/** Wrap an X25519 private key with a key derived from a password. */
export async function wrapPrivateKey(
  password: string,
  privateKey: Uint8Array
): Promise<WrappedPrivateKey> {
  return wrapKeyWith(password, privateKey, AAD_USER_KEY, DEFAULT_KDF_PARAMS);
}

/** Throws when the password is wrong or the blob was changed. */
export async function unwrapPrivateKey(
  password: string,
  wrapped: WrappedPrivateKey
): Promise<Uint8Array> {
  return unwrapKeyWith(password, wrapped, AAD_USER_KEY);
}

/** New user keypair, wrapped with the Vault password. */
export async function createUserKeys(password: string): Promise<{
  publicKey: string;
  privateKey: Uint8Array;
  wrapped: WrappedPrivateKey;
}> {
  const { publicKey, privateKey } = generateKeypair();
  const wrapped = await wrapPrivateKey(password, privateKey);
  return { publicKey, privateKey, wrapped };
}

/** Change the Vault password. Context keys and values stay the same. */
export async function rewrapPrivateKey(
  oldPassword: string,
  newPassword: string,
  wrapped: WrappedPrivateKey
): Promise<WrappedPrivateKey> {
  const privateKey = await unwrapPrivateKey(oldPassword, wrapped);
  try {
    return await wrapPrivateKey(newPassword, privateKey);
  } finally {
    wipe(privateKey);
  }
}

function sealAad(contextId: number, recipientPublicKey: string): string {
  return `getmyenv:v2:ctxkey:${contextId}:${recipientPublicKey}`;
}

function sealKek(
  shared: Uint8Array,
  ephemeralPublicKey: Uint8Array,
  recipientPublicKey: Uint8Array
): Uint8Array {
  const salt = new Uint8Array(ephemeralPublicKey.length + recipientPublicKey.length);
  salt.set(ephemeralPublicKey, 0);
  salt.set(recipientPublicKey, ephemeralPublicKey.length);
  return hkdf(sha256, shared, salt, utf8Encode(HKDF_INFO_SEAL), KEY_LENGTH);
}

/** Seal a context key to one recipient. Bound to the context id and recipient key. */
export function sealContextKey(
  contextKey: Uint8Array,
  recipientPublicKey: string,
  contextId: number
): SealedKey {
  assertKey(contextKey);
  const recipient = base64ToBytes(recipientPublicKey);
  assertKey(recipient);
  const ephemeralPrivate = x25519.utils.randomSecretKey();
  const ephemeralPublic = x25519.getPublicKey(ephemeralPrivate);
  const shared = x25519.getSharedSecret(ephemeralPrivate, recipient);
  const kek = sealKek(shared, ephemeralPublic, recipient);
  try {
    const { nonce, ciphertext } = aesGcmEncrypt(
      kek,
      contextKey,
      sealAad(contextId, recipientPublicKey)
    );
    return {
      version: CRYPTO_FORMAT_VERSION,
      algorithm: SEAL,
      ephemeralPublicKey: bytesToBase64(ephemeralPublic),
      nonce: bytesToBase64(nonce),
      ciphertext: bytesToBase64(ciphertext),
    };
  } finally {
    wipe(ephemeralPrivate, shared, kek);
  }
}

/** Open a sealed context key with the recipient's private key. */
export function openSealedKey(
  sealed: SealedKey,
  privateKey: Uint8Array,
  contextId: number
): Uint8Array {
  if (sealed.version !== CRYPTO_FORMAT_VERSION || sealed.algorithm !== SEAL) {
    throw new Error("Unsupported sealed key");
  }
  const recipientPublicKey = publicKeyFromPrivate(privateKey);
  const recipient = base64ToBytes(recipientPublicKey);
  const ephemeralPublic = base64ToBytes(sealed.ephemeralPublicKey);
  const shared = x25519.getSharedSecret(privateKey, ephemeralPublic);
  const kek = sealKek(shared, ephemeralPublic, recipient);
  try {
    const key = aesGcmDecrypt(
      kek,
      base64ToBytes(sealed.nonce),
      base64ToBytes(sealed.ciphertext),
      sealAad(contextId, recipientPublicKey)
    );
    assertKey(key);
    return key;
  } finally {
    wipe(shared, kek);
  }
}

function collectAad(requestId: string, recipientPublicKey: string): string {
  return `getmyenv:v2:collect:${requestId}:${recipientPublicKey}`;
}

/**
 * Seal a one-time value key to the CLI that asked for values (`collect`).
 * Same X25519 seal as context keys, bound to the request id and the
 * recipient's public key (standard base64) instead of a context id.
 */
export function sealCollectKey(key: Uint8Array, recipientPublicKey: string, requestId: string): SealedKey {
  assertKey(key);
  const recipient = base64ToBytes(recipientPublicKey);
  assertKey(recipient);
  const ephemeralPrivate = x25519.utils.randomSecretKey();
  const ephemeralPublic = x25519.getPublicKey(ephemeralPrivate);
  const shared = x25519.getSharedSecret(ephemeralPrivate, recipient);
  const kek = sealKek(shared, ephemeralPublic, recipient);
  try {
    const { nonce, ciphertext } = aesGcmEncrypt(kek, key, collectAad(requestId, recipientPublicKey));
    return {
      version: CRYPTO_FORMAT_VERSION,
      algorithm: SEAL,
      ephemeralPublicKey: bytesToBase64(ephemeralPublic),
      nonce: bytesToBase64(nonce),
      ciphertext: bytesToBase64(ciphertext),
    };
  } finally {
    wipe(ephemeralPrivate, shared, kek);
  }
}

/** Open a key sealed by `sealCollectKey`. Throws when the id or the private key do not match. */
export function openCollectKey(sealed: SealedKey, privateKey: Uint8Array, requestId: string): Uint8Array {
  if (sealed.version !== CRYPTO_FORMAT_VERSION || sealed.algorithm !== SEAL) {
    throw new Error("Unsupported sealed key");
  }
  const recipientPublicKey = publicKeyFromPrivate(privateKey);
  const recipient = base64ToBytes(recipientPublicKey);
  const ephemeralPublic = base64ToBytes(sealed.ephemeralPublicKey);
  const shared = x25519.getSharedSecret(privateKey, ephemeralPublic);
  const kek = sealKek(shared, ephemeralPublic, recipient);
  try {
    const key = aesGcmDecrypt(
      kek,
      base64ToBytes(sealed.nonce),
      base64ToBytes(sealed.ciphertext),
      collectAad(requestId, recipientPublicKey)
    );
    assertKey(key);
    return key;
  } finally {
    wipe(shared, kek);
  }
}

function keyProofAad(recipientPublicKey: string): string {
  return `getmyenv:v2:keyproof:${recipientPublicKey}`;
}

/**
 * Seal a random 32-byte challenge to a holder's public key. Opening it proves
 * the caller holds the private key (the Vault password), not only a token.
 * Its own label: a context key or collect key never opens as a proof, so a
 * server cannot use proofs to make a client reveal a key.
 */
export function sealKeyProof(challenge: Uint8Array, recipientPublicKey: string): SealedKey {
  assertKey(challenge);
  const recipient = base64ToBytes(recipientPublicKey);
  assertKey(recipient);
  const ephemeralPrivate = x25519.utils.randomSecretKey();
  const ephemeralPublic = x25519.getPublicKey(ephemeralPrivate);
  const shared = x25519.getSharedSecret(ephemeralPrivate, recipient);
  const kek = sealKek(shared, ephemeralPublic, recipient);
  try {
    const { nonce, ciphertext } = aesGcmEncrypt(kek, challenge, keyProofAad(recipientPublicKey));
    return {
      version: CRYPTO_FORMAT_VERSION,
      algorithm: SEAL,
      ephemeralPublicKey: bytesToBase64(ephemeralPublic),
      nonce: bytesToBase64(nonce),
      ciphertext: bytesToBase64(ciphertext),
    };
  } finally {
    wipe(ephemeralPrivate, shared, kek);
  }
}

/** Open a challenge sealed by `sealKeyProof`. Throws when the private key does not match. */
export function openKeyProof(sealed: SealedKey, privateKey: Uint8Array): Uint8Array {
  if (sealed.version !== CRYPTO_FORMAT_VERSION || sealed.algorithm !== SEAL) {
    throw new Error("Unsupported sealed key");
  }
  const recipientPublicKey = publicKeyFromPrivate(privateKey);
  const recipient = base64ToBytes(recipientPublicKey);
  const ephemeralPublic = base64ToBytes(sealed.ephemeralPublicKey);
  const shared = x25519.getSharedSecret(privateKey, ephemeralPublic);
  const kek = sealKek(shared, ephemeralPublic, recipient);
  try {
    const challenge = aesGcmDecrypt(
      kek,
      base64ToBytes(sealed.nonce),
      base64ToBytes(sealed.ciphertext),
      keyProofAad(recipientPublicKey)
    );
    assertKey(challenge);
    return challenge;
  } finally {
    wipe(shared, kek);
  }
}

function secretAad(name: string): string {
  return `getmyenv:v2:secret:${name}`;
}

/** Encrypt a value with its context key. Bound to the variable name. */
export function encryptSecret(
  contextKey: Uint8Array,
  name: string,
  plaintext: string
): EncryptedSecretPayload {
  assertKey(contextKey);
  const { nonce, ciphertext } = aesGcmEncrypt(
    contextKey,
    utf8Encode(plaintext),
    secretAad(name)
  );
  return {
    version: CRYPTO_FORMAT_VERSION,
    algorithm: ALGORITHM,
    nonce: bytesToBase64(nonce),
    ciphertext: bytesToBase64(ciphertext),
  };
}

/** Where a vault value belongs: its context and the version of that context's key. */
export type ValueBinding = { contextId: number; keyVersion: number };

function contextValueAad(bind: ValueBinding, name: string): string {
  if (!Number.isSafeInteger(bind.contextId) || bind.contextId < 0 || !Number.isSafeInteger(bind.keyVersion) || bind.keyVersion < 0) {
    throw new Error("Invalid value binding");
  }
  return `getmyenv:v3:secret\n${bind.contextId}\n${bind.keyVersion}\n${name}`;
}

/**
 * Encrypt a vault value (version 3): bound to its context id, the context's
 * key version and the name, so the server cannot move it to another context
 * or replay it under an older key.
 */
export function encryptContextValue(
  contextKey: Uint8Array,
  bind: ValueBinding,
  name: string,
  plaintext: string
): EncryptedSecretPayload {
  assertKey(contextKey);
  const { nonce, ciphertext } = aesGcmEncrypt(contextKey, utf8Encode(plaintext), contextValueAad(bind, name));
  return {
    version: CONTEXT_VALUE_VERSION,
    algorithm: ALGORITHM,
    nonce: bytesToBase64(nonce),
    ciphertext: bytesToBase64(ciphertext),
  };
}

/** Open a vault value: version 3 with its binding, or version 2 (name only) written before. */
export function decryptContextValue(
  contextKey: Uint8Array,
  bind: ValueBinding,
  name: string,
  payload: EncryptedSecretPayload
): string {
  if (payload.version === CRYPTO_FORMAT_VERSION) return decryptSecret(contextKey, name, payload);
  if (payload.version !== CONTEXT_VALUE_VERSION || payload.algorithm !== ALGORITHM) {
    throw new Error("Unsupported secret payload");
  }
  return utf8Decode(
    aesGcmDecrypt(
      contextKey,
      base64ToBytes(payload.nonce),
      base64ToBytes(payload.ciphertext),
      contextValueAad(bind, name)
    )
  );
}

/**
 * Encrypt a vault value: version 3 bound to its context and key version when
 * v3 is true, else version 2 (name only) for readers that predate version 3.
 */
export function sealContextValue(
  contextKey: Uint8Array,
  bind: ValueBinding,
  name: string,
  plaintext: string,
  v3: boolean
): EncryptedSecretPayload {
  return v3 ? encryptContextValue(contextKey, bind, name, plaintext) : encryptSecret(contextKey, name, plaintext);
}

/** Version 2 only (links, ask links, grants). Throws when the key is wrong, the name differs, or the payload was changed. */
export function decryptSecret(
  contextKey: Uint8Array,
  name: string,
  payload: EncryptedSecretPayload
): string {
  if (payload.version !== CRYPTO_FORMAT_VERSION || payload.algorithm !== ALGORITHM) {
    throw new Error("Unsupported secret payload");
  }
  return utf8Decode(
    aesGcmDecrypt(
      contextKey,
      base64ToBytes(payload.nonce),
      base64ToBytes(payload.ciphertext),
      secretAad(name)
    )
  );
}

function parseJsonObject(raw: string, what: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Invalid ${what}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid ${what}`);
  }
  return parsed as Record<string, unknown>;
}

function hasStrings(o: Record<string, unknown>, keys: string[]): boolean {
  return keys.every((k) => typeof o[k] === "string" && (o[k] as string).length > 0);
}

export function serializePayload(payload: EncryptedSecretPayload): string {
  return JSON.stringify(payload);
}

export function parsePayload(raw: string): EncryptedSecretPayload {
  const o = parseJsonObject(raw, "encrypted secret payload");
  if (
    (o.version !== CRYPTO_FORMAT_VERSION && o.version !== CONTEXT_VALUE_VERSION) ||
    o.algorithm !== ALGORITHM ||
    !hasStrings(o, ["nonce", "ciphertext"])
  ) {
    throw new Error("Invalid encrypted secret payload");
  }
  return o as unknown as EncryptedSecretPayload;
}

export function serializeWrappedKey(wrapped: WrappedPrivateKey): string {
  return JSON.stringify(wrapped);
}

export function parseWrappedKey(raw: string): WrappedPrivateKey {
  const o = parseJsonObject(raw, "wrapped key");
  if (
    o.version !== CRYPTO_FORMAT_VERSION ||
    o.kdf !== KDF ||
    !hasStrings(o, ["salt", "nonce", "ciphertext"]) ||
    !o.kdfParams ||
    typeof o.kdfParams !== "object"
  ) {
    throw new Error("Invalid wrapped key");
  }
  assertKdfParams(o.kdfParams as WrappedPrivateKey["kdfParams"]);
  return o as unknown as WrappedPrivateKey;
}

export function serializeSealedKey(sealed: SealedKey): string {
  return JSON.stringify(sealed);
}

export function parseSealedKey(raw: string): SealedKey {
  const o = parseJsonObject(raw, "sealed key");
  if (
    o.version !== CRYPTO_FORMAT_VERSION ||
    o.algorithm !== SEAL ||
    !hasStrings(o, ["ephemeralPublicKey", "nonce", "ciphertext"])
  ) {
    throw new Error("Invalid sealed key");
  }
  return o as unknown as SealedKey;
}

/**
 * Server tokens carry their own private key after the first dot, and since
 * format 3 the owner's signing public key after a second dot: the CLI accepts
 * only a key share signed by it. Only the part before the first dot is sent
 * to the server.
 */
export function joinServerToken(authPart: string, privateKey: Uint8Array, ownerSigningKey?: string): string {
  const base = `${authPart}.${bytesToBase64Url(privateKey)}`;
  if (ownerSigningKey === undefined) return base;
  const signer = base64ToBytes(ownerSigningKey);
  assertKey(signer);
  return `${base}.${bytesToBase64Url(signer)}`;
}

export function splitServerToken(token: string): {
  authPart: string;
  privateKey: Uint8Array | null;
  /** Standard base64. Null for tokens made before format 3. */
  ownerSigningKey: string | null;
} {
  const dot = token.indexOf(".");
  if (dot < 0) return { authPart: token, privateKey: null, ownerSigningKey: null };
  const parts = token.slice(dot + 1).split(".");
  if (parts.length > 2) throw new Error("Invalid server token");
  const privateKey = base64UrlToBytes(parts[0]!);
  assertKey(privateKey);
  let ownerSigningKey: string | null = null;
  if (parts.length === 2) {
    const signer = base64UrlToBytes(parts[1]!);
    assertKey(signer);
    ownerSigningKey = bytesToBase64(signer);
  }
  return { authPart: token.slice(0, dot), privateKey, ownerSigningKey };
}
