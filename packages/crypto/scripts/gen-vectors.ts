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
import { ed25519, x25519 } from "@noble/curves/ed25519.js";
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
      version: S.sealVersion,
      algorithm: S.algorithms.seal,
      ephemeralPublicKey: b64(ephPub),
      nonce: b64(nonce),
      ciphertext: b64(gcm(kek, nonce, te.encode(aad)).encrypt(key)),
    },
  };
}

function value(key: Uint8Array, name: string, plaintext: string, nonce: Uint8Array) {
  return {
    version: S.sealVersion,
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
    version: S.sealVersion,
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

// 6. Format 3: the account's signing key, a signed share of the context key
// above, attestations of a member's and a server token's key, and a value
// bound to its context id and key version.
const label = (template: string, parts: Record<string, string | number>) => specLabel(template, parts);
const signingSeed = hkdf(sha256, accountPrivate, new Uint8Array(0), te.encode(S.hkdfInfo.signingKey), 32);
const signingPublic = ed25519.getPublicKey(signingSeed);
const keyVersion = 3;
const canonical = JSON.stringify({
  version: ctx.sealed.version,
  algorithm: ctx.sealed.algorithm,
  ephemeralPublicKey: ctx.sealed.ephemeralPublicKey,
  nonce: ctx.sealed.nonce,
  ciphertext: ctx.sealed.ciphertext,
});
const shareMsg = label(S.signed.share, {
  CONTEXT_ID: contextId,
  KEY_VERSION: keyVersion,
  RECIPIENT_PUBLIC_KEY: ctx.recipientPublicKey,
  SEALED_KEY_HASH: b64(sha256(te.encode(canonical))),
});
const memberPrivate = seq(0x31, 32);
const memberPublic = b64(x25519.getPublicKey(memberPrivate));
const memberMsg = label(S.signed.member, { PROJECT_ID: 9, USER_ID: 12, MEMBER_PUBLIC_KEY: memberPublic });
const tokenPrivate = seq(0x51, 32);
const tokenPublic = b64(x25519.getPublicKey(tokenPrivate));
const tokenMsg = label(S.signed.token, { PROJECT_ID: 9, CONTEXT_ID: contextId, TOKEN_PUBLIC_KEY: tokenPublic });
const v3Nonce = seq(0x20, 12);
const v3 = {
  signingSeedHex: hex(signingSeed),
  signingPublicKey: b64(signingPublic),
  share: {
    contextId,
    keyVersion,
    recipientPublicKey: ctx.recipientPublicKey,
    sealed: ctx.sealed,
    canonicalSealedKey: canonical,
    message: shareMsg,
    signature: b64(ed25519.sign(te.encode(shareMsg), signingSeed)),
  },
  member: {
    projectId: 9,
    userId: 12,
    publicKey: memberPublic,
    message: memberMsg,
    signature: b64(ed25519.sign(te.encode(memberMsg), signingSeed)),
  },
  token: {
    projectId: 9,
    contextId,
    publicKey: tokenPublic,
    message: tokenMsg,
    signature: b64(ed25519.sign(te.encode(tokenMsg), signingSeed)),
  },
  value: {
    contextId,
    keyVersion,
    name: NAME,
    plaintext: PLAINTEXT,
    payload: {
      version: S.contextValueVersion,
      algorithm: S.algorithms.value,
      nonce: b64(v3Nonce),
      ciphertext: b64(
        gcm(contextKey, v3Nonce, te.encode(label(S.aad.contextValue, { CONTEXT_ID: contextId, KEY_VERSION: keyVersion, NAME })))
          .encrypt(te.encode(PLAINTEXT))
      ),
    },
  },
};

const vectors = { vault, context, link, linkWithPin, collect, v3 };
const out = `// Generated by scripts/gen-vectors.ts. Do not edit by hand.
// Fixed inputs and what the getmyenv protocol (format ${S.formatVersion}, reading ${S.sealVersion}) produces from them.
// vectors.test.ts opens each one with the package API.

export const TEST_VECTORS = ${JSON.stringify(vectors, null, 2)} as const;
`;
fs.writeFileSync(path.join(import.meta.dirname, "../src/vectors.ts"), out);
console.log("wrote src/vectors.ts");
