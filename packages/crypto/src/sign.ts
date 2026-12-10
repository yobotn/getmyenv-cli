import { ed25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { base64ToBytes, bytesToBase64, utf8Encode } from "./bytes.js";
import type { SealedKey } from "./types.js";
import { assertKey, wipe } from "./wrap.js";

/**
 * Signed key shares (format 3).
 *
 * Every holder of an X25519 private key (account, guest project, server
 * token) derives an Ed25519 signing key from it. A client signs each context
 * key share it writes, and each member or server token key it vouches for.
 * Readers check the signer, so a server cannot hand out a key it chose or
 * redirect keys to a public key it chose without the client noticing.
 */

const HKDF_INFO_SIGN = "getmyenv:v3:sign";
const SHARE_LABEL = "getmyenv:v3:share";
const MEMBER_LABEL = "getmyenv:v3:member";
const TOKEN_LABEL = "getmyenv:v3:token";

/** An Ed25519 signature and the public key that made it, both standard base64. */
export type KeySignature = { signerPublicKey: string; signature: string };

/** What a share signature binds. keyVersion is the context's key version the share belongs to. */
export type ShareFields = {
  contextId: number;
  keyVersion: number;
  recipientPublicKey: string;
  sealedKey: SealedKey;
};

export type MemberKeyFields = { projectId: number; userId: number; publicKey: string };
export type TokenKeyFields = { projectId: number; contextId: number; publicKey: string };

function signingSeed(privateKey: Uint8Array): Uint8Array {
  assertKey(privateKey);
  return hkdf(sha256, privateKey, new Uint8Array(0), utf8Encode(HKDF_INFO_SIGN), 32);
}

/** The Ed25519 signing key derived from an X25519 private key. Caller wipes secretKey. */
export function signingKeyFromPrivate(privateKey: Uint8Array): { secretKey: Uint8Array; publicKey: string } {
  const secretKey = signingSeed(privateKey);
  return { secretKey, publicKey: bytesToBase64(ed25519.getPublicKey(secretKey)) };
}

/** Only the signing public key. */
export function signingPublicKey(privateKey: Uint8Array): string {
  const { secretKey, publicKey } = signingKeyFromPrivate(privateKey);
  wipe(secretKey);
  return publicKey;
}

/** The sealed key as JSON with its five fields in a fixed order. What a share signature hashes. */
export function canonicalSealedKey(sealed: SealedKey): string {
  return JSON.stringify({
    version: sealed.version,
    algorithm: sealed.algorithm,
    ephemeralPublicKey: sealed.ephemeralPublicKey,
    nonce: sealed.nonce,
    ciphertext: sealed.ciphertext,
  });
}

/** SHA-256 of canonicalSealedKey, standard base64. */
export function sealedKeyHash(sealed: SealedKey): string {
  return bytesToBase64(sha256(utf8Encode(canonicalSealedKey(sealed))));
}

function int(n: number): string {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error("Invalid number in a signed message");
  return String(n);
}

export function shareMessage(f: ShareFields): string {
  return [SHARE_LABEL, int(f.contextId), int(f.keyVersion), f.recipientPublicKey, sealedKeyHash(f.sealedKey)].join("\n");
}

export function memberKeyMessage(f: MemberKeyFields): string {
  return [MEMBER_LABEL, int(f.projectId), int(f.userId), f.publicKey].join("\n");
}

export function tokenKeyMessage(f: TokenKeyFields): string {
  return [TOKEN_LABEL, int(f.projectId), int(f.contextId), f.publicKey].join("\n");
}

function sign(privateKey: Uint8Array, message: string): KeySignature {
  const { secretKey, publicKey } = signingKeyFromPrivate(privateKey);
  try {
    return { signerPublicKey: publicKey, signature: bytesToBase64(ed25519.sign(utf8Encode(message), secretKey)) };
  } finally {
    wipe(secretKey);
  }
}

function verify(message: () => string, sig: KeySignature | null | undefined): boolean {
  if (!sig || typeof sig.signerPublicKey !== "string" || typeof sig.signature !== "string") return false;
  try {
    const pub = base64ToBytes(sig.signerPublicKey);
    const s = base64ToBytes(sig.signature);
    if (pub.length !== 32 || s.length !== 64) return false;
    return ed25519.verify(s, utf8Encode(message()), pub, { zip215: false });
  } catch {
    return false;
  }
}

/** Sign a context key share with the signing key derived from this X25519 private key. */
export function signShare(privateKey: Uint8Array, f: ShareFields): KeySignature {
  return sign(privateKey, shareMessage(f));
}

/** True when sig is a valid signature of this exact share by sig.signerPublicKey. Who that is, the caller decides. */
export function verifyShare(f: ShareFields, sig: KeySignature | null | undefined): boolean {
  return verify(() => shareMessage(f), sig);
}

/** The owner vouches for a member's X25519 public key, after checking its fingerprint. */
export function signMemberKey(privateKey: Uint8Array, f: MemberKeyFields): KeySignature {
  return sign(privateKey, memberKeyMessage(f));
}

export function verifyMemberKey(f: MemberKeyFields, sig: KeySignature | null | undefined): boolean {
  return verify(() => memberKeyMessage(f), sig);
}

/** The owner vouches for a server token's X25519 public key when making it. */
export function signTokenKey(privateKey: Uint8Array, f: TokenKeyFields): KeySignature {
  return sign(privateKey, tokenKeyMessage(f));
}

export function verifyTokenKey(f: TokenKeyFields, sig: KeySignature | null | undefined): boolean {
  return verify(() => tokenKeyMessage(f), sig);
}

/**
 * What a reader makes of a share's signature:
 * - trusted: valid, by one of the signers the reader accepts.
 * - untrusted: valid, by a key the reader does not accept (yet).
 * - invalid: a signature that does not verify. Never accept it.
 * - unsigned: written before format 3.
 */
export type ShareVerdict =
  | { verdict: "trusted"; signer: string }
  | { verdict: "untrusted"; signer: string }
  | { verdict: "invalid" }
  | { verdict: "unsigned" };

export function judgeShare(
  f: ShareFields,
  sig: KeySignature | null | undefined,
  trustedSigners: readonly string[]
): ShareVerdict {
  if (!sig) return { verdict: "unsigned" };
  if (!verifyShare(f, sig)) return { verdict: "invalid" };
  return trustedSigners.includes(sig.signerPublicKey)
    ? { verdict: "trusted", signer: sig.signerPublicKey }
    : { verdict: "untrusted", signer: sig.signerPublicKey };
}

/** Short comparable form of a signing public key, like publicKeyFingerprint. */
export function signingKeyFingerprint(signerPublicKey: string): string {
  const bytes = base64ToBytes(signerPublicKey);
  assertKey(bytes);
  const hex = Array.from(sha256(bytes).subarray(0, 10), (b) => b.toString(16).padStart(2, "0")).join("");
  return hex.toUpperCase().match(/.{4}/g)!.join(" ");
}
