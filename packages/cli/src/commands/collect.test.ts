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
import { COLLECT_PULL_DURATION, FACTS, collectPullLink } from "@getmyenv/shared";

const SECRET = ["sk", "live", "collectTestValue123"].join("_");
const request = vi.fn();
const upload = vi.fn();
const writeKey = vi.fn();
const ensure = vi.fn();
const order: string[] = [];
let tokenKind = "folder";
let protection: "open" | "locked" = "open";
/** Contexts that are Read-only whatever `protection` says. */
const lockedSlugs = new Set<string>();
/** The folder's token: unset means a folder without a getmyenv project. */
let session: string | undefined = "gme_folder";
const answers: string[] = [];
const clients: string[] = [];
const startSetup = vi.fn(async () => {
  session = "gme_folder";
});

vi.mock("../lib/bootstrap.js", () => ({ ensureTokenAndLink: ensure }));
vi.mock("../lib/context.js", () => ({
  resolveContext: (_who: unknown, _meta: unknown, slug?: string) => ({
    id: 1,
    slug: slug ?? "development",
    name: "Development",
    protection: lockedSlugs.has(slug ?? "development") ? "locked" : protection,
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
vi.mock("../lib/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/api.js")>()),
  getSessionToken: () => session,
  resolveApiUrl: (override?: string) => override ?? "https://getmyenv.test",
  ApiClient: class {
    constructor(baseUrl: string, token?: string) {
      clients.push(`${baseUrl} ${token ?? "no-token"}`);
    }
    request = request;
  },
}));
vi.mock("../lib/fs.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/fs.js")>()),
  readLine: vi.fn(async () => answers.shift() ?? ""),
}));
vi.mock("./start.js", () => ({ startSetup }));
const delivered = vi.fn(async (_v: Record<string, string>, _c: string[], _o: unknown, _s: string) => 0);
vi.mock("../lib/deliver.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/deliver.js")>()),
  deliverToCommand: delivered,
}));

const { collectCommand, collectPullCommand, collectRowState, collectStatusCommand, collectStatusLines, openCollected, parseCollectNames } = await import(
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
  lockedSlugs.clear();
  session = "gme_folder";
  answers.length = 0;
  clients.length = 0;
  startSetup.mockClear();
  delivered.mockReset();
  delivered.mockImplementation(async () => 0);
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

  describe("in a terminal", () => {
    let ttyIn: boolean | undefined;
    let ttyOut: boolean | undefined;
    beforeEach(() => {
      ttyIn = process.stdin.isTTY;
      ttyOut = process.stdout.isTTY;
      Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
      Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
    });
    afterEach(() => {
      Object.defineProperty(process.stdin, "isTTY", { value: ttyIn, configurable: true });
      Object.defineProperty(process.stdout, "isTTY", { value: ttyOut, configurable: true });
    });

    it("shows the names and when they were sent, and stores nothing unless the person says yes", async () => {
      const link = await makeLink(["API_KEY"]);
      const sent = browserPayload(link, ID, { API_KEY: SECRET });
      // Recent: values wait only COLLECT_PULL_DAYS for pull.
      const submittedAt = new Date(Date.now() - 60 * 60_000).toISOString();
      request.mockImplementation(async (_m: string, url: string) =>
        url === "/api/cli/collect" ? { requests: [row({ submittedAt })] } : url.endsWith("/pull") ? sent : { ok: true }
      );
      answers.push("n");
      await collectPullCommand({});
      expect(upload).not.toHaveBeenCalled();
      expect(request.mock.calls.some(([, url]) => String(url).endsWith("/done"))).toBe(false);
      expect(readCollectEntries()[ID]).toBeDefined();
      const text = out.join("\n");
      expect(text).toContain("API_KEY");
      expect(text).toContain(new Date(submittedAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }));

      answers.push("y");
      await collectPullCommand({});
      expect(upload).toHaveBeenCalledWith(expect.objectContaining({ pairs: { API_KEY: SECRET } }));
    }, 30_000);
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
      throw new ApiError("The values were deleted.", 404, "collect_gone", undefined, { reason: "values_deleted" });
    });
    await collectPullCommand({});
    expect(process.exitCode).toBeUndefined();
    expect(readCollectEntries()).toEqual({});
    expect(upload).not.toHaveBeenCalled();
    expect(out.join("\n")).toContain(`the values were deleted because they were not pulled within ${COLLECT_PULL_DURATION}`);
  });

  it("trusts the state the server reports: deleted values are forgotten without a pull", async () => {
    await makeLink(["API_KEY"]);
    // The local clock says the values are fresh; the server says they were deleted.
    request.mockResolvedValueOnce({ requests: [row({ state: "values_deleted", valuesDeletedAt: new Date().toISOString() })] });
    await collectPullCommand({});
    expect(request).toHaveBeenCalledTimes(1);
    expect(readCollectEntries()).toEqual({});
    expect(out.join("\n")).toContain(`not pulled within ${COLLECT_PULL_DURATION}`);
    expect(process.exitCode).toBeUndefined();
  });

  it("a local clock running ahead does not drop the key of a link the server still calls waiting", async () => {
    await makeLink(["API_KEY"]);
    const past = new Date(Date.now() - 3_600_000).toISOString();
    request.mockResolvedValueOnce({ requests: [row({ submittedAt: null, expiresAt: past, state: "waiting" })] });
    await collectPullCommand({});
    expect(readCollectEntries()[ID]).toBeDefined();
    // And the other way round: the server says expired, so the key goes.
    request.mockResolvedValueOnce({ requests: [row({ submittedAt: null, state: "expired" })] });
    await collectPullCommand({});
    expect(readCollectEntries()).toEqual({});
    expect(out.join("\n")).toContain("expired with nothing sent");
  });

  it("a context made Read-only after the link: explains, keeps the key, and -c stores elsewhere", async () => {
    const link = await makeLink(["API_KEY"]);
    lockedSlugs.add("staging");
    const sent = browserPayload(link, ID, { API_KEY: SECRET });
    request.mockImplementation(async (_m: string, url: string) =>
      url === "/api/cli/collect" ? { requests: [row({ state: "sent", readOnly: true })] } : url.endsWith("/pull") ? sent : { ok: true }
    );
    await collectPullCommand({});
    const text = out.join("\n");
    expect(text).toContain("staging is now Read-only");
    expect(text).toContain(FACTS.readOnlyWho);
    expect(text).toContain("collect pull -c <context>");
    expect(text).toContain(`within ${COLLECT_PULL_DURATION}`);
    expect(process.exitCode).toBe(1);
    expect(order).not.toContain("unlock");
    expect(upload).not.toHaveBeenCalled();
    expect(readCollectEntries()[ID]).toBeDefined();
    // -c with another Read-only context is refused the same way.
    lockedSlugs.add("production");
    await collectPullCommand({ context: "production" });
    expect(upload).not.toHaveBeenCalled();
    process.exitCode = undefined;
    await collectPullCommand({ context: "development" });
    expect(upload).toHaveBeenCalledWith(
      expect.objectContaining({ context: expect.objectContaining({ slug: "development" }), pairs: { API_KEY: SECRET } })
    );
    expect(readCollectEntries()).toEqual({});
    expect(process.exitCode).toBeUndefined();
  });

  it("status flags a link whose context became Read-only", () => {
    const lines = collectStatusLines([row({ state: "sent", readOnly: true })], new Set([ID]));
    expect(lines[0]).toContain("staging is now Read-only: npx getmyenv collect pull -c <context>");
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

describe("collect in a folder without a project", () => {
  const PULL_SECRET = "s".repeat(43);
  let ttyBefore: boolean | undefined;
  let stdoutTtyBefore: boolean | undefined;
  beforeEach(() => {
    session = undefined;
    ttyBefore = process.stdin.isTTY;
    stdoutTtyBefore = process.stdout.isTTY;
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
  });
  afterEach(() => {
    Object.defineProperty(process.stdin, "isTTY", { value: ttyBefore, configurable: true });
    Object.defineProperty(process.stdout, "isTTY", { value: stdoutTtyBefore, configurable: true });
  });

  /** Make a link without a project. Returns it, as printed. */
  async function makeLink(): Promise<string> {
    request.mockResolvedValueOnce({ id: ID, expiresAt: "2026-12-07T00:00:00.000Z", pullSecret: PULL_SECRET });
    await collectCommand(["API_KEY"], {});
    return out.find((l) => l.includes("/c/"))!;
  }

  /** The server answers the pull with what the page sent, then done. */
  function serverSent(link: string) {
    const sent = browserPayload(link, ID, { API_KEY: SECRET });
    request.mockImplementation(async (_m: string, p: string) => {
      if (p === `/api/collect/${ID}/pull`) return { state: "sent", ...sent };
      if (p === `/api/collect/${ID}/done`) return { ok: true };
      throw new Error(`unexpected ${p}`);
    });
  }

  it("makes the link without a token or setup, and keeps the key and pull secret in collect.json", async () => {
    const link = await makeLink();
    expect(ensure).not.toHaveBeenCalled();
    expect(clients).toEqual([`${API} no-token`]);
    const [method, p, body] = request.mock.calls[0]!;
    expect([method, p]).toEqual(["POST", "/api/collect"]);
    expect(body.context).toBeUndefined();
    expect(link.startsWith(`${API}/c/${ID}#`)).toBe(true);
    const entry = readCollectEntries()[ID]!;
    expect(entry.pullSecret).toBe(PULL_SECRET);
    expect(entry.projectId).toBe("");
    expect(JSON.stringify(request.mock.calls)).not.toContain(entry.privateKey);
  });

  it("refuses -c and a link longer than a day", async () => {
    await expect(collectCommand(["API_KEY"], { context: "staging" })).rejects.toThrow("no context yet");
    await expect(collectCommand(["API_KEY"], { expires: "7d" })).rejects.toThrow("--expires 1h or 24h");
    expect(request).not.toHaveBeenCalled();
  });

  it("pull while waiting stores nothing and keeps the key", async () => {
    await makeLink();
    request.mockResolvedValueOnce({ state: "waiting", expiresAt: "2026-12-07T00:00:00.000Z" });
    await collectPullCommand({});
    expect(out.join("\n")).toContain("still waiting");
    expect(readCollectEntries()[ID]).toBeDefined();
  });

  it("pull, yes: sets up a project, stores the values there, then clears the link", async () => {
    const link = await makeLink();
    serverSent(link);
    answers.push("");
    await collectPullCommand({});
    expect(startSetup).toHaveBeenCalledTimes(1);
    expect(upload).toHaveBeenCalledWith(expect.objectContaining({ pairs: { API_KEY: SECRET } }));
    expect(request.mock.calls.map((c) => c[1])).toContain(`/api/collect/${ID}/done`);
    expect(readCollectEntries()[ID]).toBeUndefined();
    expect(out.join("\n")).not.toContain(SECRET);
  });

  it("pull, no then show: prints each value once, clears the link, stores nothing", async () => {
    const link = await makeLink();
    serverSent(link);
    answers.push("n", "y");
    await collectPullCommand({});
    expect(startSetup).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
    expect(out).toContain(`API_KEY=${SECRET}`);
    expect(readCollectEntries()[ID]).toBeUndefined();
  });

  it("pull, no then show, with output to a pipe: refuses to print, clears nothing, the values keep waiting", async () => {
    const link = await makeLink();
    serverSent(link);
    answers.push("n", "y");
    Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true });
    await expect(collectPullCommand({})).rejects.toThrow("shows values only in a terminal");
    expect(out.join("\n")).not.toContain(SECRET);
    expect(request.mock.calls.map((c) => c[1])).not.toContain(`/api/collect/${ID}/done`);
    expect(readCollectEntries()[ID]).toBeDefined();
  });

  it("pull, no and no: nothing shown or cleared, the values keep waiting", async () => {
    const link = await makeLink();
    serverSent(link);
    answers.push("n", "n");
    await collectPullCommand({});
    expect(out.join("\n")).not.toContain(SECRET);
    expect(request.mock.calls.map((c) => c[1])).not.toContain(`/api/collect/${ID}/done`);
    expect(readCollectEntries()[ID]).toBeDefined();
  });

  it("pull refuses -c: there is no context yet", async () => {
    await makeLink();
    await expect(collectPullCommand({ context: "staging" })).rejects.toThrow("no context yet");
  });

  it("pull says the values were deleted when the server tells the link's maker", async () => {
    await makeLink();
    const { ApiError } = await import("../lib/api.js");
    request.mockRejectedValueOnce(new ApiError("Deleted.", 404, "collect_gone", undefined, { reason: "values_deleted" }));
    await collectPullCommand({});
    expect(out.join("\n")).toContain(`the values were deleted because they were not pulled within ${COLLECT_PULL_DURATION}`);
    expect(readCollectEntries()[ID]).toBeUndefined();
  });

  it("pull needs a terminal: it asks where the values go", async () => {
    await makeLink();
    Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
    await expect(collectPullCommand({})).rejects.toThrow("needs a terminal");
  });

  it("once the folder has a project, pull stores earlier links there after the person says yes", async () => {
    const link = await makeLink();
    session = "gme_folder";
    answers.push("y");
    serverSent(link);
    const sent = browserPayload(link, ID, { API_KEY: SECRET });
    request.mockImplementation(async (_m: string, p: string) => {
      if (p === "/api/cli/collect") return { requests: [] };
      if (p === `/api/collect/${ID}/pull`) return { state: "sent", ...sent };
      if (p === `/api/collect/${ID}/done`) return { ok: true };
      throw new Error(`unexpected ${p}`);
    });
    await collectPullCommand({});
    expect(upload).toHaveBeenCalledWith(expect.objectContaining({ pairs: { API_KEY: SECRET } }));
    expect(readCollectEntries()[ID]).toBeUndefined();
  });

  describe("with a pull link from the ask page", () => {
    /** What /ask makes: a keypair in the browser, the public key in the ask link, the rest in the pull link. */
    function askPage(origin = API) {
      const { publicKey, privateKey } = generateKeypair();
      const askLink = `${origin}/c/${ID}#${bytesToBase64Url(base64ToBytes(publicKey))}`;
      const pullLink = collectPullLink({
        origin,
        id: ID,
        pullSecret: PULL_SECRET,
        privateKey: bytesToBase64Url(privateKey),
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        names: ["API_KEY"],
      });
      return { askLink, pullLink };
    }

    it("in a project folder: stores the values without asking or printing them, then clears the link", async () => {
      session = "gme_folder";
      const { askLink, pullLink } = askPage();
      const sent = browserPayload(askLink, ID, { API_KEY: SECRET, NOT_ASKED: "x" });
      request.mockImplementation(async (_m: string, p: string, body?: { pullSecret?: string }) => {
        if (p === "/api/cli/collect") return { requests: [] };
        if (p === `/api/collect/${ID}/pull` && body?.pullSecret === PULL_SECRET) return { state: "sent", ...sent };
        if (p === `/api/collect/${ID}/done`) return { ok: true };
        throw new Error(`unexpected ${p}`);
      });
      Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
      await collectPullCommand({}, pullLink);
      expect(upload).toHaveBeenCalledWith(expect.objectContaining({ pairs: { API_KEY: SECRET } }));
      expect(request.mock.calls.map((c) => c[1])).toContain(`/api/collect/${ID}/done`);
      expect(readCollectEntries()[ID]).toBeUndefined();
      expect(out.join("\n")).not.toContain(SECRET);
    });

    it("without a project and a terminal: refuses, keeps the link for a later pull, and says so", async () => {
      const { pullLink } = askPage();
      Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
      await expect(collectPullCommand({}, pullLink)).rejects.toThrow("The pull link is saved in .getmyenv/collect.json");
      expect(readCollectEntries()[ID]).toBeDefined();
      expect(request).not.toHaveBeenCalled();
    });

    it("refuses a cut link or one from another server, and saves nothing", async () => {
      const { pullLink } = askPage();
      await expect(collectPullCommand({}, pullLink.slice(0, -8))).rejects.toThrow("not a whole pull link");
      await expect(collectPullCommand({}, askPage("https://evil.example").pullLink)).rejects.toThrow(
        "this folder uses https://getmyenv.test"
      );
      expect(request).not.toHaveBeenCalled();
      expect(fs.existsSync(collectFilePath())).toBe(false);
    });
  });

  describe("pull to a command (-- <command>)", () => {
    beforeEach(() => {
      // An AI agent: no terminal anywhere.
      Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
      Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true });
    });

    it("needs no project and no terminal: the values go only to the command, then the server deletes them", async () => {
      const link = await makeLink();
      serverSent(link);
      await collectPullCommand({}, undefined, ["node", "deploy.js"]);
      expect(ensure).not.toHaveBeenCalled();
      expect(startSetup).not.toHaveBeenCalled();
      expect(upload).not.toHaveBeenCalled();
      expect(delivered).toHaveBeenCalledTimes(1);
      expect(delivered.mock.calls[0]![0]).toEqual({ API_KEY: SECRET });
      expect(delivered.mock.calls[0]![1]).toEqual(["node", "deploy.js"]);
      const paths = request.mock.calls.map((c) => c[1]);
      expect(paths.indexOf(`/api/collect/${ID}/done`)).toBeGreaterThan(paths.indexOf(`/api/collect/${ID}/pull`));
      expect(readCollectEntries()[ID]).toBeUndefined();
      expect(out.join("\n")).not.toContain(SECRET);
      expect(fs.existsSync(path.join(dir, ".getmyenv", "token.json"))).toBe(false);
    });

    it("a failed command deletes nothing: the values and the key stay for the next try", async () => {
      const link = await makeLink();
      serverSent(link);
      delivered.mockResolvedValue(2);
      await collectPullCommand({}, undefined, ["node", "deploy.js"]);
      expect(request.mock.calls.map((c) => c[1])).not.toContain(`/api/collect/${ID}/done`);
      expect(readCollectEntries()[ID]).toBeDefined();
      expect(process.exitCode).toBe(2);
      expect(out.join("\n")).toContain("were not deleted");
      expect(out.join("\n")).not.toContain(SECRET);
    });

    it("while waiting, runs nothing and exits 1", async () => {
      await makeLink();
      request.mockResolvedValueOnce({ state: "waiting", expiresAt: "2026-12-07T00:00:00.000Z" });
      await collectPullCommand({}, undefined, ["node", "deploy.js"]);
      expect(delivered).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
      expect(out.join("\n")).toContain("Nothing ran");
      expect(readCollectEntries()[ID]).toBeDefined();
    });

    it("while an agent grant is active, keeps values hidden: --no-mask is refused", async () => {
      const link = await makeLink();
      serverSent(link);
      fs.writeFileSync(
        path.join(dir, ".getmyenv", "grant.json"),
        JSON.stringify({
          version: 1,
          grants: {
            ["g".repeat(22)]: {
              key: "k".repeat(43),
              apiOrigin: API,
              projectId: "p1",
              context: "development",
              names: ["DATABASE_URL"],
              expiresAt: new Date(Date.now() + 600_000).toISOString(),
              createdAt: new Date().toISOString(),
            },
          },
        })
      );
      await expect(collectPullCommand({ mask: false }, undefined, ["node", "deploy.js"])).rejects.toThrow("agent grant is active");
      expect(delivered).not.toHaveBeenCalled();
      // Masked delivery still works: these values were sent for the agent, not taken from the vault.
      await collectPullCommand({}, undefined, ["node", "deploy.js"]);
      expect(delivered).toHaveBeenCalledTimes(1);
    });

    it("refuses -c, and --stdin without a command", async () => {
      await makeLink();
      await expect(collectPullCommand({ context: "staging" }, undefined, ["x"])).rejects.toThrow("Drop -c");
      await expect(collectPullCommand({ stdin: true })).rejects.toThrow("Put the command after --");
      expect(delivered).not.toHaveBeenCalled();
    });

    it("in a project folder, gives the project's links to the command without storing them", async () => {
      session = "gme_folder";
      request.mockResolvedValueOnce({ id: ID, expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
      await collectCommand(["API_KEY"], { context: "staging" });
      const link = out.find((l) => l.includes(`/c/${ID}#`))!;
      const sent = browserPayload(link, ID, { API_KEY: SECRET });
      request.mockReset();
      request.mockImplementation(async (_m: string, url: string) => {
        if (url === "/api/cli/collect") {
          return {
            requests: [
              {
                id: ID,
                names: ["API_KEY"],
                context: "staging",
                createdAt: new Date().toISOString(),
                expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
                submittedAt: new Date().toISOString(),
                pulledAt: null,
              },
            ],
          };
        }
        if (url === `/api/cli/collect/${ID}/pull`) return sent;
        if (url === `/api/cli/collect/${ID}/done`) return { ok: true };
        throw new Error(url);
      });
      await collectPullCommand({}, undefined, ["node", "deploy.js"]);
      expect(writeKey).not.toHaveBeenCalled();
      expect(upload).not.toHaveBeenCalled();
      expect(delivered.mock.calls[0]![0]).toEqual({ API_KEY: SECRET });
      expect(request.mock.calls.map((c) => c[1])).toContain(`/api/cli/collect/${ID}/done`);
      expect(readCollectEntries()[ID]).toBeUndefined();
    });
  });

  it("status lists this folder's links without starting setup", async () => {
    await makeLink();
    out.length = 0;
    await collectStatusCommand({});
    expect(ensure).not.toHaveBeenCalled();
    expect(out.join("\n")).toContain("API_KEY");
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

  it("uses the server's state, and works it out for an older server that sends none", () => {
    const now = Date.parse("2026-12-20T12:00:00Z");
    const base = { id: ID, names: ["A_KEY"], context: "development", createdAt: "2026-12-05T10:00:00Z", pulledAt: null };
    const old = { ...base, expiresAt: "2026-12-06T10:00:00Z", submittedAt: "2026-12-05T11:00:00Z" };
    expect(collectRowState(old, now)).toBe("values_deleted");
    expect(collectRowState({ ...old, state: "sent" }, now)).toBe("sent");
    expect(collectRowState({ ...base, expiresAt: "2026-12-06T10:00:00Z", submittedAt: null }, now)).toBe("expired");
    const [line] = collectStatusLines([{ ...old, state: "values_deleted" }], new Set([ID]), now);
    expect(line).toContain(`not pulled within ${COLLECT_PULL_DURATION}, so the values were deleted`);
  });
});
