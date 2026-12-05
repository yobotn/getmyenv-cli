import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decryptSecret, encryptSecret, parsePayload, serializePayload } from "@getmyenv/crypto";
import { ApiError } from "../lib/api.js";

const SECRET = ["sk", "live", "grantTestValue123"].join("_");
const DB = "postgres://user:pass@db.test/app";
const OTHER = "not-granted-value-999";
const request = vi.fn();
const ensure = vi.fn();
const decrypt = vi.fn();
const lock = vi.fn();
let tokenKind = "folder";
let isGuest = false;
let protection: "open" | "locked" = "open";

vi.mock("../lib/bootstrap.js", () => ({ ensureTokenAndLink: ensure }));
vi.mock("../lib/context.js", () => ({
  resolveContext: (_who: unknown, _meta: unknown, explicit?: string) => ({
    id: explicit === "staging" ? 2 : 1,
    slug: explicit?.trim() || "development",
    name: "Development",
    protection,
  }),
}));
vi.mock("../lib/read-context.js", () => ({ decryptContext: decrypt }));
vi.mock("./lock.js", () => ({ lockThisMachine: lock }));

const {
  createAgentGrantFromValues,
  grantCommand,
  grantEndCommand,
  grantStatusLines,
  parseGrantDuration,
  parseGrantNames,
  readGrantValues,
  refuseUnderAgentGrant,
  shouldRunUnderGrant,
  GRANT_ENDED,
  GRANT_NO_TTY,
} = await import("./grant.js");
const { readGrantEntries, saveGrantEntry } = await import("../lib/grant-file.js");

const API = "https://getmyenv.test";
const ID = "AbCdEfGhIjKlMnOpQrStUv";
const ID2 = "ZyXwVuTsRqPoNmLkJiHgFe";
let out: string[] = [];
let ttyBefore: boolean | undefined;
let dir = "";
let prev = "";

function linked() {
  return {
    apiUrl: API,
    client: { request },
    meta: null,
    who: { project: { id: "p1", name: "Acme" }, token: { kind: tokenKind }, isGuest, keys: [], contexts: [] },
  };
}

function setTty(value: boolean) {
  Object.defineProperty(process.stdin, "isTTY", { value, configurable: true });
}

function entry(over: Partial<Parameters<typeof saveGrantEntry>[1]> = {}) {
  return {
    key: Buffer.alloc(32, 7).toString("base64url"),
    apiOrigin: API,
    projectId: "p1",
    context: "development",
    names: ["API_KEY"],
    expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
    createdAt: new Date().toISOString(),
    ...over,
  };
}

beforeEach(() => {
  out = [];
  tokenKind = "folder";
  isGuest = false;
  protection = "open";
  request.mockReset();
  ensure.mockReset();
  decrypt.mockReset();
  lock.mockReset();
  ensure.mockImplementation(async () => linked());
  lock.mockImplementation(async () => 1);
  decrypt.mockImplementation(async (_l: unknown, _c: unknown, data: { values: Array<{ name: string }> }) => {
    const all: Record<string, string> = { API_KEY: SECRET, DATABASE_URL: DB, OTHER_KEY: OTHER };
    return { values: Object.fromEntries(data.values.map((v) => [v.name, all[v.name]!])), missing: [], key: null };
  });
  for (const m of ["log", "error"] as const) {
    vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
  }
  ttyBefore = process.stdin.isTTY;
  prev = process.cwd();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "getmyenv-grant-"));
  fs.mkdirSync(path.join(dir, ".git"));
  process.chdir(dir);
});
afterEach(() => {
  vi.restoreAllMocks();
  Object.defineProperty(process.stdin, "isTTY", { value: ttyBefore, configurable: true });
  process.chdir(prev);
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("parseGrantDuration", () => {
  it("takes 15m, 30m, 1h or 8h, default 30m", () => {
    expect(parseGrantDuration("15m")).toBe(15 * 60_000);
    expect(parseGrantDuration(undefined)).toBe(30 * 60_000);
    expect(parseGrantDuration("8h")).toBe(8 * 3_600_000);
  });
  it("refuses anything else", () => {
    expect(() => parseGrantDuration("24h")).toThrow("--for takes 15m, 30m, 1h or 8h.");
    expect(() => parseGrantDuration("toString")).toThrow("--for takes");
  });
});

describe("parseGrantNames", () => {
  it("keeps valid names once, in order", () => {
    expect(parseGrantNames(["B_KEY", "A_KEY", "B_KEY"])).toEqual(["B_KEY", "A_KEY"]);
  });
  it("refuses values and empty lists", () => {
    expect(() => parseGrantNames(["API_KEY=x"])).toThrow("never values");
    expect(() => parseGrantNames([])).toThrow("Name the variables");
  });
});

describe("grantCommand", () => {
  const values = {
    sealedKey: null,
    values: [
      { name: "API_KEY", ciphertext: "c1" },
      { name: "DATABASE_URL", ciphertext: "c2" },
      { name: "OTHER_KEY", ciphertext: "c3" },
    ],
    missing: [{ name: "EMPTY_KEY" }],
  };

  it("refuses without a terminal, before any request", async () => {
    setTty(false);
    await expect(grantCommand(["API_KEY"], {})).rejects.toThrow(GRANT_NO_TTY);
    expect(ensure).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it("refuses server tokens, guest projects and Read-only contexts before reading values", async () => {
    setTty(true);
    tokenKind = "server";
    await expect(grantCommand(["API_KEY"], {})).rejects.toThrow("Server tokens cannot use agent grants");
    tokenKind = "folder";
    isGuest = true;
    await expect(grantCommand(["API_KEY"], {})).rejects.toThrow("claim.json");
    isGuest = false;
    protection = "locked";
    await expect(grantCommand(["API_KEY"], {})).rejects.toThrow("development is Read-only");
    expect(request).not.toHaveBeenCalled();
    expect(lock).not.toHaveBeenCalled();
  });

  it("names a missing value and changes nothing", async () => {
    setTty(true);
    request.mockResolvedValueOnce(values);
    await expect(grantCommand(["API_KEY", "EMPTY_KEY", "NOPE_KEY"], {})).rejects.toThrow(
      "EMPTY_KEY has no value in development. NOPE_KEY is not in development."
    );
    expect(decrypt).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("decrypts only the chosen names without the keychain, locks, and uploads only their ciphertext", async () => {
    setTty(true);
    request.mockResolvedValueOnce(values);
    request.mockImplementationOnce(async (_m: string, _p: string, body: { values: Record<string, string>; expiresAt: string }) => ({
      id: ID,
      names: Object.keys(body.values),
      expiresAt: body.expiresAt,
    }));
    await grantCommand(["API_KEY", "DATABASE_URL"], { for: "15m" });

    expect(decrypt).toHaveBeenCalledTimes(1);
    const [, , data, keyOpts] = decrypt.mock.calls[0]!;
    expect((data as { values: Array<{ name: string }> }).values.map((v) => v.name)).toEqual(["API_KEY", "DATABASE_URL"]);
    expect(keyOpts).toEqual({ remember: false });
    expect(lock).toHaveBeenCalledTimes(1);
    expect(lock.mock.invocationCallOrder[0]!).toBeLessThan(request.mock.invocationCallOrder[1]!);

    const [method, p, body] = request.mock.calls[1]!;
    expect(method).toBe("POST");
    expect(p).toBe("/api/cli/agent-grants");
    expect(Object.keys(body.values)).toEqual(["API_KEY", "DATABASE_URL"]);
    expect(JSON.stringify(body)).not.toContain(SECRET);
    expect(JSON.stringify(body)).not.toContain(OTHER);
    const ms = new Date(body.expiresAt).getTime() - Date.now();
    expect(ms).toBeGreaterThan(14 * 60_000);
    expect(ms).toBeLessThanOrEqual(15 * 60_000);

    const saved = readGrantEntries()[ID]!;
    expect(saved.names).toEqual(["API_KEY", "DATABASE_URL"]);
    expect(saved.context).toBe("development");
    expect(JSON.stringify(body)).not.toContain(saved.key);
    const key = Buffer.from(saved.key, "base64url");
    expect(decryptSecret(key, "API_KEY", parsePayload(body.values.API_KEY))).toBe(SECRET);
    if (process.platform !== "win32") {
      expect(fs.statSync(path.join(dir, ".getmyenv", "grant.json")).mode & 0o777).toBe(0o600);
    }
    expect(fs.readFileSync(path.join(dir, ".gitignore"), "utf8")).toContain(".getmyenv/grant.json");
    const text = out.join("\n");
    expect(text).toContain("Locked the vault on this machine");
    expect(text).not.toContain(SECRET);
  });

  it("locks even when unlocking fails", async () => {
    setTty(true);
    request.mockResolvedValueOnce(values);
    decrypt.mockRejectedValueOnce(new Error("Could not unlock."));
    await expect(grantCommand(["API_KEY"], {})).rejects.toThrow("Could not unlock.");
    expect(lock).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledTimes(1);
  });
});

describe("createAgentGrantFromValues", () => {
  it("ends the grant on the server when the key cannot be saved", async () => {
    fs.mkdirSync(path.join(dir, ".getmyenv"));
    fs.writeFileSync(path.join(dir, ".getmyenv", "grant.json"), "{ broken");
    request.mockResolvedValueOnce({ id: ID, names: ["API_KEY"], expiresAt: new Date(Date.now() + 60_000).toISOString() });
    request.mockResolvedValueOnce({ ok: true });
    await expect(
      createAgentGrantFromValues({ linked: linked() as never, context: "development", values: { API_KEY: SECRET }, durationMs: 60_000 })
    ).rejects.toThrow("grant.json is not valid");
    expect(request.mock.calls[1]!.slice(0, 2)).toEqual(["DELETE", `/api/cli/agent-grants/${ID}`]);
  });
});

describe("readGrantValues", () => {
  function sealed(name: string, value: string) {
    return serializePayload(encryptSecret(Buffer.alloc(32, 7), name, value));
  }
  const ctx = { id: 1, slug: "development", name: "Development", protection: "open" };

  it("fetches the ciphertext every time and decrypts only the names recorded here", async () => {
    saveGrantEntry(ID, entry());
    request.mockResolvedValue({
      context: ctx,
      values: [
        { name: "API_KEY", ciphertext: sealed("API_KEY", SECRET) },
        { name: "OTHER_KEY", ciphertext: sealed("OTHER_KEY", OTHER) },
      ],
      expiresAt: entry().expiresAt,
    });
    const res = await readGrantValues(linked() as never, undefined);
    expect(res.values).toEqual({ API_KEY: SECRET });
    expect(res.missing).toEqual([]);
    expect(res.context.slug).toBe("development");
    await readGrantValues(linked() as never, undefined);
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[0]!.slice(0, 2)).toEqual(["POST", `/api/cli/agent-grants/${ID}/use`]);
  });

  it("forgets the key and refuses when the server says the grant ended", async () => {
    saveGrantEntry(ID, entry());
    request.mockRejectedValueOnce(new ApiError("gone", 404, "agent_grant_gone"));
    await expect(readGrantValues(linked() as never, undefined)).rejects.toThrow(GRANT_ENDED);
    expect(readGrantEntries()).toEqual({});
  });

  it("refuses an expired grant without asking the server", async () => {
    saveGrantEntry(ID, entry({ expiresAt: new Date(Date.now() - 1000).toISOString() }));
    await expect(readGrantValues(linked() as never, undefined)).rejects.toThrow(GRANT_ENDED);
    expect(request).not.toHaveBeenCalled();
    expect(readGrantEntries()).toEqual({});
  });

  it("names the granted context when run asks for another", async () => {
    saveGrantEntry(ID, entry());
    await expect(readGrantValues(linked() as never, "staging")).rejects.toThrow(
      "covers development, not staging"
    );
    expect(request).not.toHaveBeenCalled();
  });

  it("refuses guest projects even with a grant file", async () => {
    saveGrantEntry(ID, entry());
    isGuest = true;
    await expect(readGrantValues(linked() as never, undefined)).rejects.toThrow("Guest projects cannot use agent grants");
  });
});

describe("guards under a grant", () => {
  it("refuse without a terminal while a grant is active, naming it", () => {
    saveGrantEntry(ID, entry({ names: ["API_KEY", "DATABASE_URL"] }));
    setTty(false);
    expect(shouldRunUnderGrant()).toBe(true);
    expect(() => refuseUnderAgentGrant("export")).toThrow(
      /export is off without a terminal while an agent grant is active in this folder \(API_KEY, DATABASE_URL from development/
    );
    expect(() => refuseUnderAgentGrant("export")).toThrow("npx getmyenv grant end");
  });
  it("stay out of the way in a terminal, or without a grant", () => {
    setTty(false);
    expect(shouldRunUnderGrant()).toBe(false);
    expect(() => refuseUnderAgentGrant("export")).not.toThrow();
    saveGrantEntry(ID, entry());
    setTty(true);
    expect(shouldRunUnderGrant()).toBe(false);
    expect(() => refuseUnderAgentGrant("export")).not.toThrow();
  });
  it("treat a broken grant.json as active", () => {
    fs.mkdirSync(path.join(dir, ".getmyenv"));
    fs.writeFileSync(path.join(dir, ".getmyenv", "grant.json"), "{ broken");
    setTty(false);
    expect(shouldRunUnderGrant()).toBe(true);
    expect(() => refuseUnderAgentGrant("push")).toThrow("grant.json is not valid");
  });
});

describe("grantEndCommand", () => {
  it("ends every grant made in this folder and deletes the keys", async () => {
    saveGrantEntry(ID, entry());
    saveGrantEntry(ID2, entry({ context: "staging" }));
    request.mockResolvedValueOnce({ ok: true });
    request.mockRejectedValueOnce(new ApiError("gone", 404, "agent_grant_gone"));
    await grantEndCommand(undefined, {});
    expect(request.mock.calls.map((c) => c.slice(0, 2))).toEqual([
      ["DELETE", `/api/cli/agent-grants/${ID}`],
      ["DELETE", `/api/cli/agent-grants/${ID2}`],
    ]);
    expect(readGrantEntries()).toEqual({});
    expect(fs.existsSync(path.join(dir, ".getmyenv", "grant.json"))).toBe(false);
  });
  it("refuses an id that is not a grant id", async () => {
    await expect(grantEndCommand("nope", {})).rejects.toThrow("not a grant id");
  });
});

describe("grantStatusLines", () => {
  it("shows names, context, state and uses, never values", () => {
    const now = Date.parse("2026-12-05T12:00:00Z");
    const lines = grantStatusLines(
      [
        {
          id: ID,
          context: "development",
          names: ["API_KEY", "DATABASE_URL"],
          createdAt: "2026-12-05T11:50:00Z",
          expiresAt: "2026-12-05T12:20:00Z",
          endedAt: null,
          uses: 3,
          lastUsedAt: "2026-12-05T11:58:00Z",
          thisFolder: true,
        },
        {
          id: ID2,
          context: "staging",
          names: ["X_KEY"],
          createdAt: "2026-12-05T10:00:00Z",
          expiresAt: "2026-12-05T10:15:00Z",
          endedAt: null,
          uses: 1,
          lastUsedAt: null,
          thisFolder: false,
        },
      ],
      now
    );
    expect(lines[0]).toContain("active until");
    expect(lines[0]).toContain("3 uses");
    expect(lines[0]).toContain("(this folder)");
    expect(lines[1]).toBe("  API_KEY, DATABASE_URL");
    expect(lines[2]).toContain("expired");
    expect(lines[2]).toContain("1 use");
    expect(grantStatusLines([])[0]).toContain("No agent grants");
  });
});
