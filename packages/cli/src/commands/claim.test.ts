import { base64ToBytes, generateKeypair, sealKeyProof, wrapPrivateKey } from "@getmyenv/crypto";
import { FACTS } from "@getmyenv/shared";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { VaultInfo } from "../lib/vault.js";

const answers: string[] = [];
let folderToken: { token: string; projectId: string } | null = null;
vi.mock("../lib/credentials.js", async (orig) => ({
  ...(await orig<typeof import("../lib/credentials.js")>()),
  readFolderToken: vi.fn(() => folderToken),
}));
vi.mock("../lib/fs.js", async (orig) => ({
  ...(await orig<typeof import("../lib/fs.js")>()),
  promptHidden: vi.fn(async () => answers.shift() ?? ""),
}));

const { answerClaimChallenge, assertOwnerPublicKey, claimPageUrl, guestTokenFor } = await import("./claim.js");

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

describe("claim start and finish", () => {
  it("opens a claim page URL with only the session id", () => {
    const url = claimPageUrl("https://getmyenv.com/", "sess123");
    expect(url).toBe("https://getmyenv.com/claim#session=sess123");
    expect(url).not.toMatch(/code=/);
  });

  it("starts with this folder's guest token for the project, and none for another project", () => {
    folderToken = { token: "guest-token", projectId: "4" };
    expect(guestTokenFor({ projectId: "4" })).toBe("guest-token");
    expect(guestTokenFor({ projectId: "5" })).toBeNull();
    folderToken = null;
    expect(guestTokenFor({ projectId: "4" })).toBeNull();
  });

  it("answers the server's challenge with the guest private key", () => {
    const guest = generateKeypair();
    const secret = new Uint8Array(32).fill(7);
    const proof = answerClaimChallenge({ challenge: sealKeyProof(secret, guest.publicKey), ticket: "t" }, guest.privateKey);
    expect(proof.ticket).toBe("t");
    expect(base64ToBytes(proof.answer)).toEqual(secret);
    expect(() =>
      answerClaimChallenge({ challenge: sealKeyProof(secret, guest.publicKey), ticket: "t" }, generateKeypair().privateKey)
    ).toThrow();
  });
});
