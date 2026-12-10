import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { verifyAccessRequest } from "@getmyenv/crypto";
import { MACHINE_PROOF_HEADER, machineProofMessageV2 } from "@getmyenv/shared";

let dir: string;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "getmyenv-identity-"));
  process.env.GETMYENV_CONFIG_DIR = dir;
  process.env.GETMYENV_MACHINE_LABEL = "web-1";
});
afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  delete process.env.GETMYENV_CONFIG_DIR;
  delete process.env.GETMYENV_MACHINE_LABEL;
});

const { machineProofHeader, signMachineProof, tokenHash } = await import("./identity.js");

describe("machine proof", () => {
  it("signs version 2: the project, context, key, time, token and label", () => {
    const hash = tokenHash("gme_secret");
    expect(hash).toBe(createHash("sha256").update("gme_secret").digest("hex"));
    const proof = signMachineProof("3", "production", "https://getmyenv.com", hash);
    expect(proof.version).toBe(2);
    expect(proof.label).toBe("web-1");
    const message = machineProofMessageV2("3", "production", proof.publicKey, proof.timestamp, hash, "web-1");
    expect(verifyAccessRequest(proof.publicKey, message, proof.signature)).toBe(true);
    const other = machineProofMessageV2("3", "production", proof.publicKey, proof.timestamp, tokenHash("other"), "web-1");
    expect(verifyAccessRequest(proof.publicKey, other, proof.signature)).toBe(false);
  });

  it("puts a fresh proof in a header for the approval poll", () => {
    const [name, value] = machineProofHeader("3", "production", "https://getmyenv.com", tokenHash("gme_secret"));
    expect(name).toBe(MACHINE_PROOF_HEADER);
    const proof = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    expect(proof).toMatchObject({ version: 2, label: "web-1" });
  });
});
