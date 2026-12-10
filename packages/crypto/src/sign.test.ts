import { describe, expect, it } from "vitest";
import {
  canonicalSealedKey,
  decryptContextValue,
  decryptSecret,
  encryptContextValue,
  encryptSecret,
  generateContextKey,
  generateKeypair,
  joinServerToken,
  sealContextValue,
  parsePayload,
  sealContextKey,
  sealedKeyHash,
  serializePayload,
  signingKeyFromPrivate,
  signMemberKey,
  signShare,
  signTokenKey,
  splitServerToken,
  verifyMemberKey,
  verifyShare,
  verifyTokenKey,
  type SealedKey,
} from "./index.js";

function share(recipient = generateKeypair()) {
  const key = generateContextKey();
  const sealedKey = sealContextKey(key, recipient.publicKey, 7);
  return { contextId: 7, keyVersion: 3, recipientPublicKey: recipient.publicKey, sealedKey };
}

describe("signing key", () => {
  it("is derived from the X25519 private key, the same every time, and differs per key", () => {
    const a = generateKeypair();
    const b = generateKeypair();
    expect(signingKeyFromPrivate(a.privateKey).publicKey).toBe(signingKeyFromPrivate(a.privateKey).publicKey);
    expect(signingKeyFromPrivate(a.privateKey).publicKey).not.toBe(signingKeyFromPrivate(b.privateKey).publicKey);
    // Never the X25519 public key itself.
    expect(signingKeyFromPrivate(a.privateKey).publicKey).not.toBe(a.publicKey);
  });
});

describe("share signatures", () => {
  it("verify for the signer and the exact share", () => {
    const owner = generateKeypair();
    const s = share();
    const sig = signShare(owner.privateKey, s);
    expect(sig.signerPublicKey).toBe(signingKeyFromPrivate(owner.privateKey).publicKey);
    expect(verifyShare(s, sig)).toBe(true);
  });

  it("fail when any bound field changes", () => {
    const owner = generateKeypair();
    const s = share();
    const sig = signShare(owner.privateKey, s);
    expect(verifyShare({ ...s, contextId: 8 }, sig)).toBe(false);
    expect(verifyShare({ ...s, keyVersion: 4 }, sig)).toBe(false);
    expect(verifyShare({ ...s, recipientPublicKey: generateKeypair().publicKey }, sig)).toBe(false);
    expect(verifyShare({ ...s, sealedKey: share().sealedKey }, sig)).toBe(false);
  });

  it("fail for a signature by another key presented under the first key", () => {
    const owner = generateKeypair();
    const server = generateKeypair();
    const s = share();
    const forged = signShare(server.privateKey, s);
    expect(verifyShare(s, { ...forged, signerPublicKey: signingKeyFromPrivate(owner.privateKey).publicKey })).toBe(false);
  });

  it("fail on garbage instead of throwing", () => {
    const s = share();
    expect(verifyShare(s, { signerPublicKey: "AAAA", signature: "AAAA" })).toBe(false);
    expect(verifyShare(s, { signerPublicKey: "", signature: "" })).toBe(false);
  });

  it("hash the sealed key in a fixed field order, whatever order the JSON came in", () => {
    const s = share().sealedKey;
    const reordered = JSON.parse(
      JSON.stringify({ ciphertext: s.ciphertext, nonce: s.nonce, ephemeralPublicKey: s.ephemeralPublicKey, algorithm: s.algorithm, version: s.version })
    ) as SealedKey;
    expect(canonicalSealedKey(reordered)).toBe(canonicalSealedKey(s));
    expect(sealedKeyHash(reordered)).toBe(sealedKeyHash(s));
  });
});

describe("member and token attestations", () => {
  it("bind the project, the member and their key", () => {
    const owner = generateKeypair();
    const member = generateKeypair();
    const a = { projectId: 1, userId: 2, publicKey: member.publicKey };
    const sig = signMemberKey(owner.privateKey, a);
    expect(verifyMemberKey(a, sig)).toBe(true);
    expect(verifyMemberKey({ ...a, projectId: 9 }, sig)).toBe(false);
    expect(verifyMemberKey({ ...a, userId: 9 }, sig)).toBe(false);
    expect(verifyMemberKey({ ...a, publicKey: generateKeypair().publicKey }, sig)).toBe(false);
  });

  it("a member attestation never verifies as a token attestation", () => {
    const owner = generateKeypair();
    const k = generateKeypair().publicKey;
    const sig = signMemberKey(owner.privateKey, { projectId: 1, userId: 2, publicKey: k });
    expect(verifyTokenKey({ projectId: 1, contextId: 2, publicKey: k }, sig)).toBe(false);
    const t = signTokenKey(owner.privateKey, { projectId: 1, contextId: 2, publicKey: k });
    expect(verifyTokenKey({ projectId: 1, contextId: 2, publicKey: k }, t)).toBe(true);
    expect(verifyMemberKey({ projectId: 1, userId: 2, publicKey: k }, t)).toBe(false);
  });
});

describe("values bound to their context (v3)", () => {
  it("open only with the same context id, key version and name", () => {
    const key = generateContextKey();
    const bind = { contextId: 5, keyVersion: 2 };
    const p = encryptContextValue(key, bind, "API_KEY", "secret");
    expect(p.version).toBe(3);
    expect(decryptContextValue(key, bind, "API_KEY", parsePayload(serializePayload(p)))).toBe("secret");
    expect(() => decryptContextValue(key, { contextId: 6, keyVersion: 2 }, "API_KEY", p)).toThrow();
    expect(() => decryptContextValue(key, { contextId: 5, keyVersion: 3 }, "API_KEY", p)).toThrow();
    expect(() => decryptContextValue(key, bind, "OTHER", p)).toThrow();
  });

  it("still open version 2 values, and link payloads stay version 2", () => {
    const key = generateContextKey();
    const old = encryptSecret(key, "API_KEY", "secret");
    expect(old.version).toBe(2);
    expect(decryptContextValue(key, { contextId: 5, keyVersion: 2 }, "API_KEY", old)).toBe("secret");
    // A v3 value never opens through the link path, which has no context.
    expect(() => decryptSecret(key, "API_KEY", encryptContextValue(key, { contextId: 5, keyVersion: 2 }, "API_KEY", "x"))).toThrow();
  });
});

describe("writing vault values", () => {
  it("writes version 2 until every reader takes version 3, then version 3 bound to the context", () => {
    const key = generateContextKey();
    const bind = { contextId: 5, keyVersion: 2 };
    expect(sealContextValue(key, bind, "API_KEY", "secret", false).version).toBe(2);
    const v3 = sealContextValue(key, bind, "API_KEY", "secret", true);
    expect(v3.version).toBe(3);
    expect(decryptContextValue(key, bind, "API_KEY", v3)).toBe("secret");
  });
});

describe("server tokens with the owner's signing key", () => {
  it("carry it as a third part, and two-part tokens still split", () => {
    const { privateKey } = generateKeypair();
    const owner = signingKeyFromPrivate(generateKeypair().privateKey).publicKey;
    const t = splitServerToken(joinServerToken("authPartXYZ", privateKey, owner));
    expect(t.authPart).toBe("authPartXYZ");
    expect(t.privateKey).toEqual(privateKey);
    expect(t.ownerSigningKey).toBe(owner);
    const old = splitServerToken(joinServerToken("authPartXYZ", privateKey));
    expect(old.privateKey).toEqual(privateKey);
    expect(old.ownerSigningKey).toBeNull();
    expect(() => splitServerToken(`authPartXYZ.${"A".repeat(43)}.short`)).toThrow();
  });
});

describe("judging a share", () => {
  it("trusts only listed signers, and never a signature that does not verify", async () => {
    const { judgeShare } = await import("./index.js");
    const owner = generateKeypair();
    const server = generateKeypair();
    const s = share();
    const mine = signingKeyFromPrivate(owner.privateKey).publicKey;
    expect(judgeShare(s, signShare(owner.privateKey, s), [mine]).verdict).toBe("trusted");
    expect(judgeShare(s, signShare(server.privateKey, s), [mine]).verdict).toBe("untrusted");
    expect(judgeShare(s, { ...signShare(server.privateKey, s), signerPublicKey: mine }, [mine]).verdict).toBe("invalid");
    expect(judgeShare(s, null, [mine]).verdict).toBe("unsigned");
  });
});
