import { generateKeypair, wrapPrivateKey } from "@getmyenv/crypto";
import { FACTS } from "@getmyenv/shared";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { VaultInfo } from "../lib/vault.js";

const answers: string[] = [];
vi.mock("../lib/fs.js", async (orig) => ({
  ...(await orig<typeof import("../lib/fs.js")>()),
  promptHidden: vi.fn(async () => answers.shift() ?? ""),
}));

const { assertOwnerPublicKey } = await import("./claim.js");

const PASSWORD = "claim-test-password";
let owner: { publicKey: string; wrapped: VaultInfo["wrappedPrivateKey"] };

beforeAll(async () => {
  const pair = generateKeypair();
  owner = { publicKey: pair.publicKey, wrapped: await wrapPrivateKey(PASSWORD, pair.privateKey) };
}, 30_000);

beforeEach(() => {
  answers.length = 0;
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

function vault(publicKey: string): VaultInfo {
  return { publicKey, wrappedPrivateKey: owner.wrapped } as VaultInfo;
}

describe("claim checks the owner key before sealing guest keys to it", () => {
  it("accepts the owner's own public key", async () => {
    answers.push(PASSWORD);
    await expect(assertOwnerPublicKey(vault(owner.publicKey))).resolves.toBeUndefined();
  }, 30_000);

  it("refuses a public key the private key does not match", async () => {
    answers.push(PASSWORD);
    await expect(assertOwnerPublicKey(vault(generateKeypair().publicKey))).rejects.toThrow(FACTS.vaultKeyMismatch);
  }, 30_000);

  it("gives three tries for the Vault password", async () => {
    answers.push("wrong-1", "wrong-2", "wrong-3");
    await expect(assertOwnerPublicKey(vault(owner.publicKey))).rejects.toThrow(/Could not unlock/);
  }, 60_000);
});
