import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { identityFile, loadOrCreateIdentity } from "./identity.js";
import { fetchWhoami } from "./bootstrap.js";
import type { ApiClient } from "./api.js";

const savedConfig = process.env.GETMYENV_CONFIG_DIR;
let dir = "";

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "getmyenv-id-"));
  process.env.GETMYENV_CONFIG_DIR = dir;
});

afterEach(() => {
  if (savedConfig === undefined) delete process.env.GETMYENV_CONFIG_DIR;
  else process.env.GETMYENV_CONFIG_DIR = savedConfig;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("machine identity file", () => {
  it("refuses a project id that is not a number, so it never names a path", () => {
    for (const bad of ["../../evil", "..\\x", "1/2", "", "1.json", "abc"]) {
      expect(() => loadOrCreateIdentity(bad, "https://getmyenv.com")).toThrow(/project id/i);
    }
    expect(fs.readdirSync(dir).filter((f) => f !== "machines")).toEqual([]);
  });

  it("keeps the same file as before for getmyenv.com", () => {
    expect(identityFile("42", "https://getmyenv.com")).toBe(path.join(dir, "machines", "42.json"));
  });

  it("gives each server its own machine key", () => {
    const prod = loadOrCreateIdentity("42", "https://getmyenv.com");
    const other = loadOrCreateIdentity("42", "https://other.test");
    expect(other.publicKey).not.toBe(prod.publicKey);
    expect(loadOrCreateIdentity("42", "https://other.test/").publicKey).toBe(other.publicKey);
    expect(loadOrCreateIdentity("42", "https://getmyenv.com").publicKey).toBe(prod.publicKey);
  });
});

describe("whoami from the server", () => {
  const good = {
    project: { id: "7", name: "Acme" },
    vaultSet: true,
    token: { kind: "folder", label: null, context: null, allowedCidrs: [], newMachinePolicy: null, member: false },
    user: { email: "a@b.test" },
    isGuest: false,
    guestExpiresAt: null,
    contexts: [{ id: 1, slug: "development", name: "Development", protection: "open" }],
    keys: [{ name: "API_KEY", status: { development: "set" } }],
    rotationNeeded: [],
  };
  const client = (body: unknown) => ({ request: vi.fn().mockResolvedValue(body) }) as unknown as ApiClient;

  it("accepts a well-formed answer", async () => {
    await expect(fetchWhoami(client(good))).resolves.toMatchObject({ project: { id: "7" } });
  });

  it("refuses an answer whose project id could name a path", async () => {
    await expect(fetchWhoami(client({ ...good, project: { id: "../x", name: "Acme" } }))).rejects.toThrow(
      /unexpected answer/i
    );
  });

  it("refuses an answer with missing parts", async () => {
    await expect(fetchWhoami(client({ project: { id: "7" } }))).rejects.toThrow(/unexpected answer/i);
    await expect(fetchWhoami(client("<html>"))).rejects.toThrow(/unexpected answer/i);
  });
});
