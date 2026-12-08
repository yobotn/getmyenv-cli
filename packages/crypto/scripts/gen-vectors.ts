/**
 * Writes src/vectors.ts: fixed inputs, and what the protocol must produce from
 * them. Built from the raw primitives and the labels in src/spec.ts, never from
 * the package API, so the test that opens them with the API checks both.
 *
 *   pnpm --filter @getmyenv/crypto exec tsx scripts/gen-vectors.ts
 *
 * Only rerun when the protocol changes on purpose. A new vector file means a
 * new protocol version.
 */
import fs from "node:fs";
import path from "node:path";
import { gcm } from "@noble/ciphers/aes.js";
import { x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { argon2id } from "hash-wasm";
import { CRYPTO_SPEC, specLabel } from "../src/spec.js";

const te = new TextEncoder();
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");
const b64url = (b: Uint8Array) => Buffer.from(b).toString("base64url");
/** n bytes counting up from `start`, so every input is easy to retype. */
const seq = (start: number, n: number) => Uint8Array.from({ length: n }, (_, i) => (start + i) & 0xff);

const S = CRYPTO_SPEC;

function seal(key: Uint8Array, recipientPriv: Uint8Array, ephPriv: Uint8Array, nonce: Uint8Array, aad: string) {
  const recipientPub = x25519.getPublicKey(recipientPriv);
  const ephPub = x25519.getPublicKey(ephPriv);
  const shared = x25519.getSharedSecret(ephPriv, recipientPub);
  const salt = new Uint8Array([...ephPub, ...recipientPub]);
  const kek = hkdf(sha256, shared, salt, te.encode(S.hkdfInfo.seal), 32);
  return {
    recipientPublicKey: b64(recipientPub),
    sealed: {
      version: S.formatVersion,
      algorithm: S.algorithms.seal,
      ephemeralPublicKey: b64(ephPub),
      nonce: b64(nonce),
      ciphertext: b64(gcm(kek, nonce, te.encode(aad)).encrypt(key)),
    },
  };
}

function value(key: Uint8Array, name: string, plaintext: string, nonce: Uint8Array) {
  return {
    version: S.formatVersion,
    algorithm: S.algorithms.value,
    nonce: b64(nonce),
    ciphertext: b64(gcm(key, nonce, te.encode(specLabel(S.aad.value, { NAME: name }))).encrypt(te.encode(plaintext))),
  };
}

const NAME = "STRIPE_SECRET_KEY";
const PLAINTEXT = "sk_test_51Example0000000000";

// 1. Vault password wraps the account's X25519 private key.
const password = "correct horse battery staple";
const vaultSalt = seq(0x01, 16);
const accountPrivate = seq(0x21, 32);
const kek = await argon2id({
  password,
  salt: vaultSalt,
  parallelism: S.vaultKdf.parallelism,
  iterations: S.vaultKdf.iterations,
  memorySize: S.vaultKdf.memory,
  hashLength: S.vaultKdf.hashLength,
  outputType: "binary",
});
const wrapNonce = seq(0xa0, 12);
const vault = {
  password,
  accountPrivateKeyHex: hex(accountPrivate),
  kekHex: hex(kek),
  wrapped: {
    version: S.formatVersion,
    kdf: S.algorithms.kdf,
    kdfParams: { ...S.vaultKdf },
    salt: b64(vaultSalt),
    nonce: b64(wrapNonce),
    ciphertext: b64(gcm(kek, wrapNonce, te.encode(S.aad.vaultWrap)).encrypt(accountPrivate)),
  },
};

// 2. A context key sealed to that account, and one value under it.
const contextKey = seq(0x60, 32);
const contextId = 42;
const ctx = seal(contextKey, accountPrivate, seq(0x40, 32), seq(0xb0, 12), specLabel(S.aad.contextSeal, {
  CONTEXT_ID: contextId,
  RECIPIENT_PUBLIC_KEY: b64(x25519.getPublicKey(accountPrivate)),
}));
const context = {
  contextId,
  contextKeyHex: hex(contextKey),
  recipientPublicKey: ctx.recipientPublicKey,
  sealed: ctx.sealed,
  value: { name: NAME, plaintext: PLAINTEXT, payload: value(contextKey, NAME, PLAINTEXT, seq(0xc0, 12)) },
};

// 3. A one-time link (/send): the key K is the link's fragment.
const linkKey = seq(0x80, 32);
const link = {
  fragment: b64url(linkKey),
  name: NAME,
  plaintext: PLAINTEXT,
  payload: value(linkKey, NAME, PLAINTEXT, seq(0xd0, 12)),
};

// 4. The same link with a PIN. The value key and the server's verifier both come from K and the PIN.
const pin = "482913";
const pinKey = hkdf(sha256, linkKey, new Uint8Array(0), te.encode(specLabel(S.hkdfInfo.handoffPinKey, { PIN: pin })), 32);
const pinVerifier = hkdf(sha256, linkKey, new Uint8Array(0), te.encode(specLabel(S.hkdfInfo.handoffPinVerifier, { PIN: pin })), 32);
const linkWithPin = {
  fragment: b64url(linkKey),
  pin,
  derivedKeyHex: hex(pinKey),
  verifier: b64url(pinVerifier),
  serverStoresHex: hex(sha256(te.encode(b64url(pinVerifier)))),
  name: NAME,
  plaintext: PLAINTEXT,
  payload: value(pinKey, NAME, PLAINTEXT, seq(0xe0, 12)),
};

// 5. An ask link (/ask): one value key, sealed to the asker's public key, bound to the request id.
const askerPrivate = seq(0x90, 32);
const requestId = "c_example0000";
const valueKey = seq(0x70, 32);
const ask = seal(valueKey, askerPrivate, seq(0x50, 32), seq(0xf0, 12), specLabel(S.aad.collectSeal, {
  REQUEST_ID: requestId,
  RECIPIENT_PUBLIC_KEY: b64(x25519.getPublicKey(askerPrivate)),
}));
const collect = {
  requestId,
  askerPrivateKeyHex: hex(askerPrivate),
  askerPublicKey: ask.recipientPublicKey,
  valueKeyHex: hex(valueKey),
  sealed: ask.sealed,
  value: { name: NAME, plaintext: PLAINTEXT, payload: value(valueKey, NAME, PLAINTEXT, seq(0x10, 12)) },
};

const vectors = { vault, context, link, linkWithPin, collect };
const out = `// Generated by scripts/gen-vectors.ts. Do not edit by hand.
// Fixed inputs and what the getmyenv protocol (format ${S.formatVersion}) produces from them.
// vectors.test.ts opens each one with the package API.

export const TEST_VECTORS = ${JSON.stringify(vectors, null, 2)} as const;
`;
fs.writeFileSync(path.join(import.meta.dirname, "../src/vectors.ts"), out);
console.log("wrote src/vectors.ts");
