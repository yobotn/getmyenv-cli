import { describe, expect, it } from "vitest";
import { decryptSecret, encryptSecret } from "./envelope.js";
import { deriveHandoffPinKeys, generateHandoffPin, normalizeHandoffPin } from "./handoff-pin.js";
import { generateContextKey } from "./kdf.js";

describe("deriveHandoffPinKeys", () => {
  const k = generateContextKey();

  it("is stable for the same key and PIN", () => {
    const a = deriveHandoffPinKeys(k, "123456");
    const b = deriveHandoffPinKeys(k, "123 456");
    expect(a.verifier).toBe(b.verifier);
    expect(a.key).toEqual(b.key);
  });

  it("changes with the PIN and with the key", () => {
    const base = deriveHandoffPinKeys(k, "123456");
    expect(deriveHandoffPinKeys(k, "123457").verifier).not.toBe(base.verifier);
    expect(deriveHandoffPinKeys(k, "123457").key).not.toEqual(base.key);
    expect(deriveHandoffPinKeys(generateContextKey(), "123456").verifier).not.toBe(base.verifier);
  });

  it("gives a key that is neither K nor the verifier", () => {
    const { key, verifier } = deriveHandoffPinKeys(k, "000000");
    expect(key).not.toEqual(k);
    expect(Buffer.from(key).toString("base64url")).not.toBe(verifier);
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("needs the PIN to decrypt: K alone or a wrong PIN fails", () => {
    const { key } = deriveHandoffPinKeys(k, "424242");
    const payload = encryptSecret(key, "API_KEY", "sk_live_x");
    expect(decryptSecret(deriveHandoffPinKeys(k, "424242").key, "API_KEY", payload)).toBe("sk_live_x");
    expect(() => decryptSecret(k, "API_KEY", payload)).toThrow();
    expect(() => decryptSecret(deriveHandoffPinKeys(k, "424243").key, "API_KEY", payload)).toThrow();
  });

  it("refuses a PIN that is not 6 digits", () => {
    expect(() => deriveHandoffPinKeys(k, "12345")).toThrow("Invalid PIN");
    expect(() => deriveHandoffPinKeys(k, "abcdef")).toThrow("Invalid PIN");
  });
});

describe("handoff PIN format", () => {
  it("normalizes spaces and dashes", () => {
    expect(normalizeHandoffPin(" 123-456 ")).toBe("123456");
    expect(normalizeHandoffPin("1234567")).toBeNull();
  });

  it("generates 6 digits, keeping leading zeros", () => {
    for (let i = 0; i < 200; i++) expect(generateHandoffPin()).toMatch(/^\d{6}$/);
  });
});
