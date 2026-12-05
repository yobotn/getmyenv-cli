import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  base64ToBytes,
  base64UrlToBytes,
  bytesToBase64,
  bytesToBase64Url,
  generateKeypair,
  encryptSecret,
  getRandomBytes,
  sealCollectKey,
  serializePayload,
  serializeSealedKey,
} from "@getmyenv/crypto";

const SECRET = ["sk", "live", "collectTestValue123"].join("_");
const request = vi.fn();
const upload = vi.fn();
const writeKey = vi.fn();
const ensure = vi.fn();
const order: string[] = [];
let tokenKind = "folder";
let protection: "open" | "locked" = "open";

vi.mock("../lib/bootstrap.js", () => ({ ensureTokenAndLink: ensure }));
vi.mock("../lib/context.js", () => ({
  resolveContext: (_who: unknown, _meta: unknown, slug?: string) => ({
    id: 1,
    slug: slug ?? "development",
    name: "Development",
    protection,
  }),
}));
vi.mock("../lib/vault.js", () => ({ writeKey }));
vi.mock("../lib/upload.js", () => ({
  assertWritable: (_l: unknown, ctx: { protection: string; slug: string }) => {
    if (ctx.protection === "locked") throw new Error(`${ctx.slug} is Read-only.`);
  },
  uploadValues: upload,
}));
vi.mock("../lib/template-file.js", () => ({ syncFromLinked: vi.fn() }));

const { collectCommand, collectPullCommand, collectStatusLines, openCollected, parseCollectNames } = await import(
  "./collect.js"
);
const { readCollectEntries, collectFilePath } = await import("../lib/collect-file.js");

const API = "https://getmyenv.test";
const ID = "AbCdEfGhIjKlMnOpQrStUv";
const prev = process.cwd();
let dir = "";
let out: string[] = [];

function linked() {
  return {
    apiUrl: API,
    client: { request },
    meta: null,
    who: { token: { kind: tokenKind }, keys: [], contexts: [], project: { id: "p1", name: "App" } },
  };
}

/** What the /c/<id> page sends: values encrypted with a random key, sealed to the link's public key. */
function browserPayload(link: string, id: string, values: Record<string, string>) {
  const publicKey = bytesToBase64(base64UrlToBytes(new URL(link).hash.slice(1)));
  const key = getRandomBytes(32);
  return {
    sealedKey: serializeSealedKey(sealCollectKey(key, publicKey, id)),
    values: Object.fromEntries(
      Object.entries(values).map(([n, v]) => [n, serializePayload(encryptSecret(key, n, v))])
    ),
  };
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "getmyenv-collect-"));
  fs.mkdirSync(path.join(dir, ".git"));
  process.chdir(dir);
  out = [];
  order.length = 0;
  tokenKind = "folder";
  protection = "open";
  request.mockReset();
  upload.mockReset();
  writeKey.mockReset();
  ensure.mockReset();
  ensure.mockImplementation(async () => linked());
  writeKey.mockImplementation(async () => {
    order.push("unlock");
    return { key: new Uint8Array(32), keyVersion: 1 };
  });
  upload.mockImplementation(async () => {
    order.push("upload");
    return { set: [], pruned: [], declared: [] };
  });
  for (const m of ["log", "error"] as const) {
    vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
  }
});
afterEach(() => {
  process.chdir(prev);
  vi.restoreAllMocks();
  process.exitCode = undefined;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("parseCollectNames", () => {
  it("keeps valid names once, in order", () => {
    expect(parseCollectNames(["A_KEY", "B_KEY", "A_KEY"])).toEqual(["A_KEY", "B_KEY"]);
  });
  it("refuses values, bad names, secret-looking names and the CLI's own names", () => {
    expect(() => parseCollectNames(["API_KEY=x"])).toThrow("never values");
    expect(() => parseCollectNames(["lower case"])).toThrow("Invalid name");
    expect(() => parseCollectNames([SECRET])).toThrow();
    expect(() => parseCollectNames(["GETMYENV_TOKEN"])).toThrow("GETMYENV_");
    expect(() => parseCollectNames([])).toThrow("Name the values");
  });
  it("refuses names that change how programs start: an outsider would write them", () => {
    for (const name of ["NODE_OPTIONS", "LD_PRELOAD", "PATH", "HTTPS_PROXY"]) {
      expect(() => parseCollectNames(["API_KEY", name]), name).toThrow("how programs start");
    }
    expect(parseCollectNames(["NODE_ENV"])).toEqual(["NODE_ENV"]);
  });
  it("caps the count", () => {
    expect(() => parseCollectNames(Array.from({ length: 21 }, (_, i) => `K_${i}`))).toThrow("up to 20 names");
  });
});

describe("collect NAME...", () => {
  it("prints a link with the public key after #, and keeps the private key in a gitignored file", async () => {
    request.mockResolvedValueOnce({ id: ID, expiresAt: "2026-12-06T00:00:00.000Z" });
    await collectCommand(["STRIPE_SECRET_KEY"], { note: "For Acme" });
    const [method, url, body] = request.mock.calls[0]!;
    expect(method).toBe("POST");
    expect(url).toBe("/api/cli/collect");
    expect(body).toMatchObject({ context: "development", names: ["STRIPE_SECRET_KEY"], note: "For Acme" });
    // Nothing about the key goes to the server.
    expect(Object.keys(body).sort()).toEqual(["context", "expiresAt", "names", "note"]);
    const link = out.find((l) => l.startsWith(`${API}/c/${ID}#`))!;
    expect(base64UrlToBytes(link.split("#")[1]!)).toHaveLength(32);
    const entry = readCollectEntries()[ID]!;
    expect(entry).toMatchObject({ projectId: "p1", context: "development", names: ["STRIPE_SECRET_KEY"] });
    expect(fs.readFileSync(path.join(dir, ".gitignore"), "utf8")).toContain(".getmyenv/collect.json");
    if (process.platform !== "win32") expect(fs.statSync(collectFilePath()).mode & 0o777).toBe(0o600);
  });

  it("refuses server tokens and Read-only contexts before contacting the server", async () => {
    tokenKind = "server";
    await expect(collectCommand(["API_KEY"], {})).rejects.toThrow("Server tokens cannot use collect links");
    tokenKind = "folder";
    protection = "locked";
    await expect(collectCommand(["API_KEY"], {})).rejects.toThrow("Read-only");
    expect(request).not.toHaveBeenCalled();
  });

  it("refuses a note with a line break or too long", async () => {
    await expect(collectCommand(["API_KEY"], { note: "a\nb" })).rejects.toThrow("one line");
    await expect(collectCommand(["API_KEY"], { note: "x".repeat(201) })).rejects.toThrow("at most 200");
  });
});

describe("collect pull", () => {
  async function makeLink(names: string[]): Promise<string> {
    request.mockResolvedValueOnce({ id: ID, expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
    await collectCommand(names, { context: "staging" });
    request.mockReset();
    return out.find((l) => l.includes(`/c/${ID}#`))!;
  }
  const row = (over: Record<string, unknown> = {}) => ({
    id: ID,
    names: ["API_KEY"],
    context: "staging",
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    submittedAt: new Date().toISOString(),
    pulledAt: null,
    ...over,
  });

  it("decrypts, stores in the link's context, then clears the server and the local key, never printing the value", async () => {
    const link = await makeLink(["API_KEY", "OTHER_KEY"]);
    // The page also sends a name the link did not ask for: it is ignored.
    const sent = browserPayload(link, ID, { API_KEY: SECRET, INJECTED: "x" });
    request.mockImplementation(async (method: string, url: string) => {
      order.push(`${method} ${url}`);
      if (url === "/api/cli/collect") return { requests: [row()] };
      if (url.endsWith("/pull")) return sent;
      if (url.endsWith("/done")) return { ok: true };
      throw new Error(url);
    });
    await collectPullCommand({});
    expect(upload).toHaveBeenCalledWith(
      expect.objectContaining({ context: expect.objectContaining({ slug: "staging" }), pairs: { API_KEY: SECRET } })
    );
    expect(order).toEqual([
      "GET /api/cli/collect",
      "unlock",
      `POST /api/cli/collect/${ID}/pull`,
      "upload",
      `POST /api/cli/collect/${ID}/done`,
    ]);
    expect(readCollectEntries()).toEqual({});
    expect(out.join("\n")).not.toContain(SECRET);
    expect(out.join("\n")).toContain("Not sent: OTHER_KEY");
  });

  it("keeps the key when the upload fails, so a second pull can store the values", async () => {
    const link = await makeLink(["API_KEY"]);
    const sent = browserPayload(link, ID, { API_KEY: SECRET });
    request.mockImplementation(async (_m: string, url: string) =>
      url === "/api/cli/collect" ? { requests: [row()] } : url.endsWith("/pull") ? sent : { ok: true }
    );
    upload.mockRejectedValueOnce(new Error("Server down."));
    await collectPullCommand({});
    expect(process.exitCode).toBe(1);
    expect(request.mock.calls.some(([, url]) => String(url).endsWith("/done"))).toBe(false);
    expect(readCollectEntries()[ID]).toBeDefined();
  });

  it("forgets a link whose values the sweeper deleted, without failing", async () => {
    await makeLink(["API_KEY"]);
    const { ApiError } = await import("../lib/api.js");
    request.mockImplementation(async (_m: string, url: string) => {
      if (url === "/api/cli/collect") return { requests: [row()] };
      throw new ApiError("Nothing to pull for this link.", 404, "collect_gone");
    });
    await collectPullCommand({});
    expect(process.exitCode).toBeUndefined();
    expect(readCollectEntries()).toEqual({});
    expect(upload).not.toHaveBeenCalled();
    expect(out.join("\n")).toContain("were deleted");
  });

  it("waits on links with nothing sent yet, and forgets expired ones", async () => {
    await makeLink(["API_KEY"]);
    request.mockResolvedValueOnce({ requests: [row({ submittedAt: null })] });
    await collectPullCommand({});
    expect(readCollectEntries()[ID]).toBeDefined();
    expect(out.join("\n")).toContain("1 link still waiting");
    request.mockResolvedValueOnce({ requests: [row({ submittedAt: null, expiresAt: new Date(Date.now() - 1000).toISOString() })] });
    await collectPullCommand({});
    expect(readCollectEntries()).toEqual({});
    expect(upload).not.toHaveBeenCalled();
  });
});

describe("openCollected", () => {
  it("refuses a payload sealed for another request id", () => {
    const kp = generateKeypair();
    const key = getRandomBytes(32);
    const sent = {
      sealedKey: serializeSealedKey(sealCollectKey(key, kp.publicKey, "other-id")),
      values: { API_KEY: serializePayload(encryptSecret(key, "API_KEY", SECRET)) },
    };
    const entry = { privateKey: bytesToBase64Url(kp.privateKey), names: ["API_KEY"] };
    expect(() => openCollected(ID, entry, sent)).toThrow();
    expect(openCollected("other-id", entry, sent)).toEqual({ API_KEY: SECRET });
    expect(base64ToBytes(kp.publicKey)).toHaveLength(32);
  });
});

describe("collectStatusLines", () => {
  it("says what each link is waiting for", () => {
    const now = Date.parse("2026-12-05T12:00:00Z");
    const base = { id: ID, names: ["A_KEY", "B_KEY"], context: "development", createdAt: "2026-12-05T10:00:00Z" };
    const lines = collectStatusLines(
      [
        { ...base, expiresAt: "2026-12-06T10:00:00Z", submittedAt: null, pulledAt: null },
        { ...base, id: "x".repeat(22), expiresAt: "2026-12-06T10:00:00Z", submittedAt: "2026-12-05T11:00:00Z", pulledAt: null },
      ],
      new Set([ID]),
      now
    );
    expect(lines[0]).toContain("A_KEY, B_KEY (development)");
    expect(lines[0]).toContain("waiting for values");
    expect(lines[1]).toContain("its key is not in this folder");
  });
});
