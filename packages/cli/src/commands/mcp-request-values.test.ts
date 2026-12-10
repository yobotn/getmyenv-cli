import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const vault = vi.hoisted(() => ({
  writeKey: vi.fn(),
  forgetUnlockedKeys: vi.fn(),
}));

vi.mock("../lib/vault.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../lib/vault.js")>();
  return { ...real, writeKey: vault.writeKey, forgetUnlockedKeys: vault.forgetUnlockedKeys };
});

import { VaultPasswordNeeded } from "../lib/guest-key.js";
import { VaultUnlockFailed } from "../lib/vault.js";
import { createMcpServer } from "./mcp.js";
import { closeValuesPage } from "./mcp-tools.js";

const API = "http://localhost:9";
const TOKEN = "gme_fixture_folder_token_7f3a9c1d2e";
const VALUE = "sk_live_fixture_value_4242424242";
const PASSWORD = "fixture vault password 77";
const KEY = new Uint8Array(32).fill(7);

const WHOAMI = {
  project: { id: "1", name: "Demo" },
  vaultSet: true,
  token: { kind: "folder", label: null, context: null, allowedCidrs: [], newMachinePolicy: null },
  user: { email: "dev@example.com" },
  isGuest: false,
  guestExpiresAt: null,
  contexts: [
    { id: 1, slug: "development", name: "Development", protection: "open" },
    { id: 2, slug: "production", name: "Production", protection: "locked" },
  ],
  keys: [
    { name: "DATABASE_URL", status: { development: "set", production: "set" } },
    { name: "STRIPE_SECRET_KEY", status: { development: "missing", production: "set" } },
    { name: "RESEND_API_KEY", status: { development: "expired", production: "set" } },
  ],
};

type Call = { method: string; url: string; body: any };
let dir = "";
let calls: Call[] = [];
const envBefore = { ...process.env };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

let whoami: typeof WHOAMI = WHOAMI;

beforeEach(() => {
  whoami = WHOAMI;
  cookies.clear();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "getmyenv-mcp-rv-"));
  fs.mkdirSync(path.join(dir, ".git"));
  fs.mkdirSync(path.join(dir, ".getmyenv"));
  fs.writeFileSync(
    path.join(dir, ".getmyenv", "token.json"),
    JSON.stringify({ version: 2, token: TOKEN, apiUrl: API, projectId: "1", addedAt: "2026-01-01T00:00:00Z" })
  );
  fs.writeFileSync(path.join(dir, ".getmyenv", "project.json"), JSON.stringify({ projectId: "1", projectName: "Demo", context: "development" }));
  delete process.env.GETMYENV_TOKEN;
  delete process.env.GETMYENV_API_URL;
  process.env.GETMYENV_CONFIG_DIR = path.join(dir, ".config");
  process.env.GETMYENV_KEYCHAIN = "0";
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vault.writeKey.mockReset().mockResolvedValue({ key: KEY, keyVersion: 4 });
  vault.forgetUnlockedKeys.mockReset();
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? "GET";
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, url, body });
      const p = new URL(url).pathname;
      if (p === "/api/cli/whoami") return json(whoami);
      if (p === "/api/cli/values" && method === "POST") {
        const declare: string[] = body.declare ?? [];
        return json({
          set: (body.values as Array<{ name: string }>).map((v) => v.name),
          pruned: [],
          declared: declare.filter((n) => !WHOAMI.keys.some((k) => k.name === n)),
        });
      }
      return json({ error: "not found" }, 404);
    })
  );
});

afterEach(() => {
  closeValuesPage();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  process.env = { ...envBefore };
  fs.rmSync(dir, { recursive: true, force: true });
});

let nextId = 1;
async function call(server: ReturnType<typeof createMcpServer>, args: Record<string, unknown> = {}) {
  const line = await server.handleLine(
    JSON.stringify({ jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name: "request_values", arguments: { cwd: dir, ...args } } })
  );
  return JSON.parse(line!);
}

/** Open the page as the human's browser does, which claims it, and keep its cookie. */
const cookies = new Map<string, string>();
function open(url: string): Promise<void> {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: Number(u.port), path: u.pathname, headers: { Host: u.host } }, (res) => {
      const set = res.headers["set-cookie"]?.[0];
      if (set) cookies.set(url, set.split(";")[0]!);
      res.resume();
      res.on("end", () => resolve());
    });
    req.on("error", reject);
    req.end();
  });
}

async function post(url: string, form: Record<string, string>): Promise<{ status: number; body: string }> {
  if (!cookies.has(url)) await open(url);
  const u = new URL(url);
  const body = new URLSearchParams(form).toString();
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: Number(u.port),
        path: u.pathname,
        method: "POST",
        headers: {
          Host: u.host,
          Origin: u.origin,
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: cookies.get(url) ?? "",
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
      }
    );
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

describe("request_values", () => {
  it("opens the page for the missing and expired names, and never returns its link", async () => {
    let opened = "";
    const server = createMcpServer({ apiUrl: API, openUrl: async (u) => ((opened = u), true) });
    const res = await call(server);
    expect(res.result.isError).toBeUndefined();
    expect(opened).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v\//);
    expect(res.result.structuredContent).toMatchObject({
      context: "development",
      names: ["STRIPE_SECRET_KEY", "RESEND_API_KEY"],
      opened: true,
      asksVaultPassword: false,
    });
    const out = JSON.stringify(res);
    expect(out).not.toContain(new URL(opened).pathname);
    expect(out).not.toContain(TOKEN);
    expect(res.result.content[0].text).toContain("never pass through you");
    // The check for an unlocked machine wipes what it opened.
    expect(vault.forgetUnlockedKeys).toHaveBeenCalled();
  });

  it("never gives the agent the link when no browser opens: the human uses their terminal", async () => {
    const server = createMcpServer({ apiUrl: API, openUrl: async () => false });
    const res = await call(server);
    expect(res.result.structuredContent.opened).toBe(false);
    expect(res.result.structuredContent.url).toBeUndefined();
    expect(JSON.stringify(res)).not.toMatch(/127\.0\.0\.1:\d+\/v\//);
    expect(res.result.content[0].text).toContain("npx getmyenv set --missing -c development");
  });

  it("saves nothing when the folder was linked to another project after the request", async () => {
    let opened = "";
    const server = createMcpServer({ apiUrl: API, openUrl: async (u) => ((opened = u), true) });
    await call(server);
    whoami = { ...WHOAMI, project: { id: "2", name: "Other" } };
    fs.writeFileSync(
      path.join(dir, ".getmyenv", "token.json"),
      JSON.stringify({ version: 2, token: "gme_other", apiUrl: API, projectId: "2", addedAt: "2026-01-01T00:00:00Z" })
    );
    fs.writeFileSync(path.join(dir, ".getmyenv", "project.json"), JSON.stringify({ projectId: "2", projectName: "Other" }));
    const uploads = calls.filter((c) => c.method === "POST").length;
    const res = await post(opened, { "v:STRIPE_SECRET_KEY": VALUE });
    expect(res.body).toContain("Nothing was saved");
    expect(calls.filter((c) => c.method === "POST").length).toBe(uploads);
  });

  it("saves nothing when token.json holds another token than when the request was made", async () => {
    let opened = "";
    const server = createMcpServer({ apiUrl: API, openUrl: async (u) => ((opened = u), true) });
    await call(server);
    fs.writeFileSync(
      path.join(dir, ".getmyenv", "token.json"),
      JSON.stringify({ version: 2, token: "gme_swapped", apiUrl: API, projectId: "1", addedAt: "2026-01-01T00:00:00Z" })
    );
    const uploads = calls.filter((c) => c.method === "POST").length;
    const res = await post(opened, { "v:STRIPE_SECRET_KEY": VALUE });
    expect(res.body).toContain("Nothing was saved");
    expect(calls.filter((c) => c.method === "POST").length).toBe(uploads);
  });

  it("refuses a network folder as cwd", async () => {
    const server = createMcpServer({ apiUrl: API, openUrl: async () => true });
    for (const cwd of ["\\\\host\\share\\repo", "//host/share/repo"]) {
      const res = await call(server, { cwd });
      expect(res.result.isError).toBe(true);
      expect(res.result.content[0].text).toMatch(/network/i);
    }
  });

  it("encrypts what the human types, uploads ciphertext only, and wipes the keys", async () => {
    let opened = "";
    const server = createMcpServer({ apiUrl: API, openUrl: async (u) => ((opened = u), true) });
    await call(server, { names: ["CLOUDFLARE_API_TOKEN"] });
    // A new name is declared first, names only.
    expect(calls.find((c) => c.method === "POST")!.body).toEqual({ context: "development", values: [], declare: ["CLOUDFLARE_API_TOKEN"] });
    vault.forgetUnlockedKeys.mockClear();
    const res = await post(opened, { "v:CLOUDFLARE_API_TOKEN": VALUE });
    expect(res.body).toContain("1 value saved");
    const upload = calls.filter((c) => c.method === "POST").at(-1)!;
    expect(upload.body.context).toBe("development");
    expect(upload.body.keyVersion).toBe(4);
    expect(upload.body.values[0].name).toBe("CLOUDFLARE_API_TOKEN");
    expect(JSON.stringify(upload.body)).not.toContain(VALUE);
    expect(vault.forgetUnlockedKeys).toHaveBeenCalled();
  });

  it("asks for the Vault password when the machine is not unlocked, and maps a wrong one", async () => {
    vault.writeKey.mockRejectedValueOnce(new VaultPasswordNeeded());
    let opened = "";
    const server = createMcpServer({ apiUrl: API, openUrl: async (u) => ((opened = u), true) });
    const res = await call(server);
    expect(res.result.structuredContent.asksVaultPassword).toBe(true);
    vault.writeKey.mockRejectedValueOnce(new VaultUnlockFailed());
    const wrong = await post(opened, { "v:STRIPE_SECRET_KEY": VALUE, vault_password: "nope" });
    expect(wrong.body).toContain("Wrong Vault password.");
    const right = await post(opened, { "v:STRIPE_SECRET_KEY": VALUE, vault_password: PASSWORD });
    expect(right.body).toContain("1 value saved");
    expect(right.body).not.toContain(PASSWORD);
  });

  it("refuses an entry with a value and a Read-only context, and sends nothing", async () => {
    const server = createMcpServer({ apiUrl: API, openUrl: async () => true });
    const withValue = await call(server, { names: [`STRIPE_SECRET_KEY=${VALUE}`] });
    expect(withValue.result.isError).toBe(true);
    expect(withValue.result.content[0].text).toContain("request_values");
    expect(JSON.stringify(withValue)).not.toContain(VALUE);
    expect(calls).toEqual([]);
    const readOnly = await call(server, { context: "production" });
    expect(readOnly.result.isError).toBe(true);
    expect(readOnly.result.content[0].text).toContain("Read-only");
  });

  it("a new request closes the previous page", async () => {
    const urls: string[] = [];
    const server = createMcpServer({ apiUrl: API, openUrl: async (u) => (urls.push(u), true) });
    await call(server);
    await call(server);
    await expect(post(urls[0]!, { "v:STRIPE_SECRET_KEY": VALUE })).rejects.toThrow();
    expect((await post(urls[1]!, { "v:STRIPE_SECRET_KEY": VALUE })).body).toContain("1 value saved");
  });
});
