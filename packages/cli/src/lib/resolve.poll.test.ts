import { generateKeypair } from "@getmyenv/crypto";
import { MACHINE_PROOF_HEADER } from "@getmyenv/shared";
import { describe, expect, it, vi } from "vitest";

const machinePublicKey = generateKeypair().publicKey;
vi.mock("./authorize.js", () => ({ sleep: vi.fn(async () => undefined) }));
vi.mock("./identity.js", () => ({
  loadOrCreateIdentity: () => ({ publicKey: machinePublicKey }),
  signMachineProof: () => ({ proof: "resolve" }),
  machineProofHeader: (projectId: string, slug: string, apiUrl: string, bearerHash: string) => [
    MACHINE_PROOF_HEADER,
    `proof:${projectId}:${slug}:${apiUrl}:${bearerHash}`,
  ],
}));

const { resolveValues } = await import("./resolve.js");

describe("approval poll", () => {
  it("proves on every poll that it is the machine that asked", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const calls: Array<{ method: string; path: string; headers?: Record<string, string> }> = [];
    const answers = [
      { status: "pending", requestId: "r1", reviewUrl: "https://getmyenv.com/r", expiresAt: new Date(Date.now() + 60_000).toISOString() },
      { status: "pending" },
      { status: "approved", grantToken: "g1" },
      { status: "ok", via: "grant", context: { slug: "production" } },
    ];
    const client = {
      apiBase: "https://getmyenv.com",
      bearerHash: () => "bh",
      request: vi.fn(async (method: string, path: string, _body?: unknown, headers?: Record<string, string>) => {
        calls.push({ method, path, headers });
        return answers.shift();
      }),
    };
    await resolveValues(client as never, "p1", "production", "run");
    const polls = calls.filter((c) => c.method === "GET");
    expect(polls.map((c) => c.path)).toEqual(["/api/cli/requests/r1", "/api/cli/requests/r1"]);
    for (const p of polls) {
      expect(p.headers?.[MACHINE_PROOF_HEADER]).toBe("proof:p1:production:https://getmyenv.com:bh");
    }
  });
});
