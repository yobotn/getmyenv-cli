import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { findWranglerEntry, wranglerLoginToken, type RunWrangler } from "./wrangler-login.js";

const TOKEN = "cfoat_test-token-value";

/** A project with Wrangler installed at the root and a Worker in a subfolder. */
function project(withWrangler = true): { root: string; worker: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gme-wlogin-"));
  fs.mkdirSync(path.join(root, ".git"));
  if (withWrangler) {
    const bin = path.join(root, "node_modules", "wrangler", "bin");
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, "wrangler.js"), "");
  }
  const worker = path.join(root, "apps", "api");
  fs.mkdirSync(worker, { recursive: true });
  return { root, worker };
}

function runner(result: { code: number | null; stdout?: string; stderr?: string }, seen?: string[][]): RunWrangler {
  return async (_entry, args) => {
    seen?.push(args);
    return { code: result.code, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  };
}

describe("wrangler login for push cloudflare", () => {
  it("finds the project's Wrangler from a Worker subfolder", () => {
    const { root, worker } = project();
    expect(findWranglerEntry(worker)).toBe(path.join(root, "node_modules", "wrangler", "bin", "wrangler.js"));
  });

  it("never looks above the project root for Wrangler", () => {
    const { root, worker } = project();
    const inner = path.join(worker, "nested");
    fs.mkdirSync(path.join(inner, ".git"), { recursive: true });
    // nested is its own git project: the Wrangler in the outer root is not its own.
    expect(findWranglerEntry(inner)).toBeNull();
    expect(findWranglerEntry(worker)).toBe(path.join(root, "node_modules", "wrangler", "bin", "wrangler.js"));
  });

  it("returns the OAuth token from wrangler auth token --json", async () => {
    const { worker } = project();
    const seen: string[][] = [];
    const out = JSON.stringify({ type: "oauth", token: TOKEN }, null, 4);
    await expect(wranglerLoginToken(worker, runner({ code: 0, stdout: out }, seen))).resolves.toBe(TOKEN);
    expect(seen).toEqual([["auth", "token", "--json"]]);
  });

  it("says to install Wrangler when the project has none", async () => {
    const { worker } = project(false);
    await expect(wranglerLoginToken(worker, runner({ code: 0 }))).rejects.toThrow(/npm i -D wrangler/);
  });

  it("says to log in when Wrangler has no login", async () => {
    const { worker } = project();
    const run = runner({ code: 1, stderr: "Not logged in. Please run `wrangler login` to authenticate." });
    await expect(wranglerLoginToken(worker, run)).rejects.toThrow(/npx wrangler login/);
  });

  it("says to update an old Wrangler without auth token", async () => {
    const { worker } = project();
    const run = runner({ code: 1, stderr: "Unknown argument: token" });
    await expect(wranglerLoginToken(worker, run)).rejects.toThrow(/wrangler@latest/);
  });

  it("refuses a global API key", async () => {
    const { worker } = project();
    const out = JSON.stringify({ type: "api_key", key: "k", email: "e" });
    await expect(wranglerLoginToken(worker, runner({ code: 0, stdout: out }))).rejects.toThrow(/global API key/);
  });

  it("never quotes Wrangler's output in an error", async () => {
    const { worker } = project();
    for (const r of [
      { code: 0, stdout: `garbage ${TOKEN}` },
      { code: 2, stdout: TOKEN, stderr: `boom ${TOKEN}` },
    ]) {
      const err = await wranglerLoginToken(worker, runner(r)).catch((e: Error) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).not.toContain(TOKEN);
    }
  });
});
