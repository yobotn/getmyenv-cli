import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  base64ToBytes,
  base64UrlToBytes,
  decryptSecret,
  deriveHandoffPinKeys,
  deriveKek,
  openCollectKey,
  openSealedKey,
  publicKeyFromPrivate,
  unwrapPrivateKey,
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

  it("SPEC.md names every label and parameter in spec.ts", () => {
    const spec = fs.readFileSync(path.join(import.meta.dirname, "../SPEC.md"), "utf8");
    const want = [
      ...Object.values(CRYPTO_SPEC.aad),
      ...Object.values(CRYPTO_SPEC.hkdfInfo),
      ...Object.values(CRYPTO_SPEC.algorithms),
      `memory ${CRYPTO_SPEC.vaultKdf.memory} KiB, ${CRYPTO_SPEC.vaultKdf.iterations} iterations, parallelism ${CRYPTO_SPEC.vaultKdf.parallelism}`,
      `memory ${CRYPTO_SPEC.recoveryKdf.memory} KiB, ${CRYPTO_SPEC.recoveryKdf.iterations} iterations, parallelism ${CRYPTO_SPEC.recoveryKdf.parallelism}`,
      CRYPTO_SPEC.sealSalt,
    ];
    for (const s of want) expect(spec, `SPEC.md is missing "${s}"`).toContain(s);
  });
});
