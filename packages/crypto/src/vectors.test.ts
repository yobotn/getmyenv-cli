import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  base64ToBytes,
  base64UrlToBytes,
  canonicalSealedKey,
  decryptContextValue,
  decryptSecret,
  deriveHandoffPinKeys,
  deriveKek,
  openCollectKey,
  openSealedKey,
  publicKeyFromPrivate,
  shareMessage,
  signingKeyFromPrivate,
  signMemberKey,
  signShare,
  signTokenKey,
  unwrapPrivateKey,
  verifyMemberKey,
  verifyShare,
  verifyTokenKey,
} from "./index.js";
import { CRYPTO_SPEC } from "./spec.js";
import { TEST_VECTORS as V } from "./vectors.js";

const bytes = (h: string) => Uint8Array.from(Buffer.from(h, "hex"));
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

/**
 * The vectors were built from the raw primitives and the labels in spec.ts
 * (scripts/gen-vectors.ts). Opening them with the package API proves the
 * published spec and the code agree.
 */
describe("test vectors", () => {
  it("the Vault password derives the KEK and unwraps the private key", async () => {
    const kek = await deriveKek(V.vault.password, base64ToBytes(V.vault.wrapped.salt), V.vault.wrapped.kdfParams);
    expect(hex(kek)).toBe(V.vault.kekHex);
    const key = await unwrapPrivateKey(V.vault.password, V.vault.wrapped);
    expect(hex(key)).toBe(V.vault.accountPrivateKeyHex);
    await expect(unwrapPrivateKey("wrong password", V.vault.wrapped)).rejects.toThrow();
  }, 30_000); // Two Argon2id runs with production settings: slow on a busy machine.

  it("the private key opens the sealed context key, and that key opens the value", () => {
    const priv = bytes(V.vault.accountPrivateKeyHex);
    expect(publicKeyFromPrivate(priv)).toBe(V.context.recipientPublicKey);
    const contextKey = openSealedKey(V.context.sealed, priv, V.context.contextId);
    expect(hex(contextKey)).toBe(V.context.contextKeyHex);
    expect(decryptSecret(contextKey, V.context.value.name, V.context.value.payload)).toBe(V.context.value.plaintext);
    // Bound to the context id and the name.
    expect(() => openSealedKey(V.context.sealed, priv, V.context.contextId + 1)).toThrow();
    expect(() => decryptSecret(contextKey, "OTHER_NAME", V.context.value.payload)).toThrow();
  });

  it("a one-time link opens with the key in its fragment", () => {
    const key = base64UrlToBytes(V.link.fragment);
    expect(decryptSecret(key, V.link.name, V.link.payload)).toBe(V.link.plaintext);
  });

  it("a link with a PIN derives the value key and the verifier the server hashes", () => {
    const { key, verifier } = deriveHandoffPinKeys(base64UrlToBytes(V.linkWithPin.fragment), V.linkWithPin.pin);
    expect(hex(key)).toBe(V.linkWithPin.derivedKeyHex);
    expect(verifier).toBe(V.linkWithPin.verifier);
    expect(createHash("sha256").update(verifier).digest("hex")).toBe(V.linkWithPin.serverStoresHex);
    expect(decryptSecret(key, V.linkWithPin.name, V.linkWithPin.payload)).toBe(V.linkWithPin.plaintext);
    // The link alone does not open it.
    expect(() => decryptSecret(base64UrlToBytes(V.linkWithPin.fragment), V.linkWithPin.name, V.linkWithPin.payload)).toThrow();
  });

  it("an ask link's value key opens only with the asker's key and the request id", () => {
    const priv = bytes(V.collect.askerPrivateKeyHex);
    expect(publicKeyFromPrivate(priv)).toBe(V.collect.askerPublicKey);
    const key = openCollectKey(V.collect.sealed, priv, V.collect.requestId);
    expect(hex(key)).toBe(V.collect.valueKeyHex);
    expect(decryptSecret(key, V.collect.value.name, V.collect.value.payload)).toBe(V.collect.value.plaintext);
    expect(() => openCollectKey(V.collect.sealed, priv, "c_other")).toThrow();
  });

  it("format 3: the signing key, a signed share, member and token attestations", () => {
    const priv = bytes(V.vault.accountPrivateKeyHex);
    const signer = signingKeyFromPrivate(priv);
    expect(hex(signer.secretKey)).toBe(V.v3.signingSeedHex);
    expect(signer.publicKey).toBe(V.v3.signingPublicKey);
    const share = {
      contextId: V.v3.share.contextId,
      keyVersion: V.v3.share.keyVersion,
      recipientPublicKey: V.v3.share.recipientPublicKey,
      sealedKey: V.v3.share.sealed,
    };
    expect(canonicalSealedKey(share.sealedKey)).toBe(V.v3.share.canonicalSealedKey);
    expect(shareMessage(share)).toBe(V.v3.share.message);
    // Ed25519 is deterministic: the package makes the same bytes.
    expect(signShare(priv, share)).toEqual({ signerPublicKey: V.v3.signingPublicKey, signature: V.v3.share.signature });
    const sig = { signerPublicKey: V.v3.signingPublicKey, signature: V.v3.share.signature };
    expect(verifyShare(share, sig)).toBe(true);
    expect(verifyShare({ ...share, keyVersion: share.keyVersion + 1 }, sig)).toBe(false);
    const member = { projectId: V.v3.member.projectId, userId: V.v3.member.userId, publicKey: V.v3.member.publicKey };
    expect(signMemberKey(priv, member).signature).toBe(V.v3.member.signature);
    expect(verifyMemberKey(member, { signerPublicKey: V.v3.signingPublicKey, signature: V.v3.member.signature })).toBe(true);
    const token = { projectId: V.v3.token.projectId, contextId: V.v3.token.contextId, publicKey: V.v3.token.publicKey };
    expect(signTokenKey(priv, token).signature).toBe(V.v3.token.signature);
    expect(verifyTokenKey(token, { signerPublicKey: V.v3.signingPublicKey, signature: V.v3.token.signature })).toBe(true);
  });

  it("format 3: a value opens only with its context id, key version and name", () => {
    const key = bytes(V.context.contextKeyHex);
    const bind = { contextId: V.v3.value.contextId, keyVersion: V.v3.value.keyVersion };
    expect(decryptContextValue(key, bind, V.v3.value.name, V.v3.value.payload)).toBe(V.v3.value.plaintext);
    expect(() => decryptContextValue(key, { ...bind, keyVersion: bind.keyVersion - 1 }, V.v3.value.name, V.v3.value.payload)).toThrow();
    // The version 2 value of the same context still opens.
    expect(decryptContextValue(key, bind, V.context.value.name, V.context.value.payload)).toBe(V.context.value.plaintext);
  });

  it("SPEC.md names every label and parameter in spec.ts", () => {
    const spec = fs.readFileSync(path.join(import.meta.dirname, "../SPEC.md"), "utf8");
    const want = [
      ...Object.values(CRYPTO_SPEC.aad),
      ...Object.values(CRYPTO_SPEC.hkdfInfo),
      ...Object.values(CRYPTO_SPEC.signed),
      `Format version ${CRYPTO_SPEC.formatVersion}`,
      ...Object.values(CRYPTO_SPEC.algorithms),
      `memory ${CRYPTO_SPEC.vaultKdf.memory} KiB, ${CRYPTO_SPEC.vaultKdf.iterations} iterations, parallelism ${CRYPTO_SPEC.vaultKdf.parallelism}`,
      `memory ${CRYPTO_SPEC.recoveryKdf.memory} KiB, ${CRYPTO_SPEC.recoveryKdf.iterations} iterations, parallelism ${CRYPTO_SPEC.recoveryKdf.parallelism}`,
      CRYPTO_SPEC.sealSalt,
    ];
    // Messages with newlines are written on one line in SPEC.md, with \n for each newline.
    for (const s of want.map((w) => w.replace(/\n/g, "\\n"))) expect(spec, `SPEC.md is missing "${s}"`).toContain(s);
  });
});
