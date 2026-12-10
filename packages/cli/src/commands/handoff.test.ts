import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decryptSecret, deriveHandoffPinKeys, encryptSecret, parsePayload, serializePayload } from "@getmyenv/crypto";

const SECRET = ["sk", "live", "handoffTestValue123"].join("_");
const request = vi.fn();
const upload = vi.fn();
const writeKey = vi.fn();
const order: string[] = [];
const ensure = vi.fn();
let tokenKind = "folder";
let protection: "open" | "locked" = "open";
/** The folder's token: unset means a folder without a getmyenv project. */
let session: string | undefined = "gme_folder";
const prompted = vi.fn(async () => SECRET);
const clients: string[] = [];

vi.mock("../lib/bootstrap.js", () => ({
  ensureTokenAndLink: ensure,
}));
vi.mock("../lib/context.js", () => ({
  resolveContext: () => ({ id: 1, slug: "development", name: "Development", protection }),
}));
vi.mock("../lib/read-context.js", () => ({
  decryptContext: vi.fn(async () => ({ values: { API_KEY: SECRET }, missing: [], key: null })),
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
const delivered = vi.fn(async (_v: Record<string, string>, _c: string[], _o: unknown, _s: string) => 0);
let clipboardText = "";
vi.mock("../lib/deliver.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/deliver.js")>()),
  deliverToCommand: delivered,
}));
vi.mock("../lib/clipboard.js", () => ({ readClipboard: () => clipboardText }));
vi.mock("../lib/fs.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/fs.js")>()),
  promptHidden: prompted,
}));

const {
  createHandoffLink,
  handoffCommand,
  handoffStatusCommand,
  handoffStatusLines,
  parseHandoffExpiry,
  parseHandoffLink,
  receiveCommand,
  HANDOFF_NO_TTY,
} = await import("./handoff.js");

const API = "https://getmyenv.test";
const ID = "AbCdEfGhIjKlMnOpQrStUv";
let out: string[] = [];
let ttyBefore: boolean | undefined;

function linked() {
  return {
    apiUrl: API,
    client: { request },
    meta: null,
    who: { token: { kind: tokenKind }, keys: [], contexts: [] },
  };
}

beforeEach(() => {
  out = [];
  order.length = 0;
  tokenKind = "folder";
  protection = "open";
  session = "gme_folder";
  clients.length = 0;
  delivered.mockReset();
  delivered.mockImplementation(async () => 0);
  clipboardText = "";
  process.exitCode = undefined;
  prompted.mockReset();
  prompted.mockImplementation(async () => SECRET);
  request.mockReset();
  upload.mockReset();
  writeKey.mockReset();
  ensure.mockReset();
  ensure.mockImplementation(async () => linked());
  writeKey.mockImplementation(async () => {
    order.push("unlock");
    return { key: new Uint8Array(32), keyVersion: 1 };
  });
  upload.mockImplementation(async () => ({ set: ["API_KEY"], pruned: [], declared: [] }));
  for (const m of ["log", "error"] as const) {
    vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
  }
  ttyBefore = process.stdin.isTTY;
});
afterEach(() => {
  vi.restoreAllMocks();
  Object.defineProperty(process.stdin, "isTTY", { value: ttyBefore, configurable: true });
});

function setTty(value: boolean) {
  Object.defineProperty(process.stdin, "isTTY", { value, configurable: true });
}

describe("parseHandoffExpiry", () => {
  it("takes 1h, 24h or 7d", () => {
    expect(parseHandoffExpiry("1h")).toBe(3_600_000);
    expect(parseHandoffExpiry(undefined)).toBe(86_400_000);
    expect(parseHandoffExpiry("7d")).toBe(7 * 86_400_000);
  });
  it("refuses anything else", () => {
    expect(() => parseHandoffExpiry("30d")).toThrow("--expires takes 1h, 24h or 7d.");
    expect(() => parseHandoffExpiry("toString")).toThrow("--expires takes");
  });
});

describe("parseHandoffLink", () => {
  const key = Buffer.alloc(32, 9).toString("base64url");
  it("splits origin, id and key", () => {
    const p = parseHandoffLink(`${API}/h/${ID}#${key}`);
    expect(p.origin).toBe(API);
    expect(p.id).toBe(ID);
    expect(p.key).toHaveLength(32);
  });
  it("says when the shell dropped the part after #", () => {
    expect(() => parseHandoffLink(`${API}/h/${ID}`)).toThrow("The link has no key after #");
  });
  it("refuses a short key without echoing it", () => {
    const err = (() => {
      try {
        parseHandoffLink(`${API}/h/${ID}#abc`);
      } catch (e) {
        return String(e);
      }
    })();
    expect(err).toContain("incomplete");
    expect(err).not.toContain("abc");
  });
  it("refuses other paths", () => {
    expect(() => parseHandoffLink(`${API}/x/${ID}#${key}`)).toThrow("not a handoff link");
  });
});

describe("createHandoffLink", () => {
  it("sends name, ciphertext and expiry only. The key is in the link, never in the request", async () => {
    request.mockResolvedValue({ id: ID, expiresAt: "2026-12-06T00:00:00.000Z" });
    const { link } = await createHandoffLink({
      linked: { apiUrl: `${API}/`, client: { request } as never },
      name: "API_KEY",
      value: SECRET,
      expiresInMs: 3_600_000,
      now: Date.parse("2026-12-05T00:00:00Z"),
    });
    expect(link.startsWith(`${API}/h/${ID}#`)).toBe(true);
    const fragment = link.split("#")[1]!;
    const [method, path, body] = request.mock.calls[0]!;
    expect(method).toBe("POST");
    expect(path).toBe("/api/cli/handoffs");
    expect(Object.keys(body).sort()).toEqual(["ciphertext", "expiresAt", "name"]);
    expect(body.expiresAt).toBe("2026-12-05T01:00:00.000Z");
    const sent = JSON.stringify(request.mock.calls);
    expect(sent).not.toContain(fragment);
    expect(sent).not.toContain(SECRET);
    // The receiver opens it with the key from the link and the name.
    const key = Buffer.from(fragment, "base64url");
    expect(decryptSecret(new Uint8Array(key), "API_KEY", parsePayload(body.ciphertext))).toBe(SECRET);
  });

  it("with a PIN: sends a verifier, never the PIN, and only the key plus the PIN decrypts", async () => {
    request.mockResolvedValue({ id: ID, expiresAt: "2026-12-06T00:00:00.000Z", pin: true });
    const { link } = await createHandoffLink({
      linked: { apiUrl: API, client: { request } as never },
      name: "API_KEY",
      value: SECRET,
      expiresInMs: 3_600_000,
      pin: "135790",
    });
    const key = new Uint8Array(Buffer.from(link.split("#")[1]!, "base64url"));
    const body = request.mock.calls[0]![2];
    expect(Object.keys(body).sort()).toEqual(["ciphertext", "expiresAt", "name", "pinVerifier"]);
    expect(body.pinVerifier).toBe(deriveHandoffPinKeys(key, "135790").verifier);
    expect(JSON.stringify(request.mock.calls)).not.toContain("135790");
    const payload = parsePayload(body.ciphertext);
    expect(() => decryptSecret(key, "API_KEY", payload)).toThrow();
    expect(decryptSecret(deriveHandoffPinKeys(key, "135790").key, "API_KEY", payload)).toBe(SECRET);
  });

  it("with a PIN: refuses to show a link when the server did not store the PIN", async () => {
    request.mockResolvedValue({ id: ID, expiresAt: "2026-12-06T00:00:00.000Z" });
    await expect(
      createHandoffLink({
        linked: { apiUrl: API, client: { request } as never },
        name: "API_KEY",
        value: SECRET,
        expiresInMs: 3_600_000,
        pin: "135790",
      })
    ).rejects.toThrow("does not check PINs");
  });
});

describe("handoffCommand --pin", () => {
  it("prints a 6-digit PIN on stderr, apart from the link", async () => {
    setTty(true);
    session = undefined;
    request.mockResolvedValue({ id: ID, expiresAt: "2026-12-06T00:00:00.000Z", pin: true });
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void logs.push(a.join(" ")));
    await handoffCommand("API_KEY", { pin: true });
    expect(logs).toEqual([expect.stringContaining(`${API}/h/${ID}#`)]);
    const pinLine = out.find((l) => l.startsWith("PIN: "));
    expect(pinLine).toMatch(/^PIN: .*\d{6}.*another way/);
    expect(request.mock.calls[0]![2].pinVerifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});

describe("handoffCommand", () => {
  it("refuses without a terminal before any request", async () => {
    setTty(false);
    await expect(handoffCommand("API_KEY", {})).rejects.toThrow(HANDOFF_NO_TTY);
    expect(ensure).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it("refuses a value in argv without printing it", async () => {
    setTty(true);
    const err = await handoffCommand(`API_KEY=${SECRET}`, {}).catch((e: Error) => e.message);
    expect(err).toContain("never a value");
    expect(err).not.toContain(SECRET);
    expect(ensure).not.toHaveBeenCalled();
  });

  it("reads the value from the context, prints the link and never the value", async () => {
    setTty(true);
    request.mockImplementation(async (method: string, path: string) => {
      if (method === "GET") return { sealedKey: null, values: [{ name: "API_KEY", ciphertext: "x" }], missing: [] };
      expect(path).toBe("/api/cli/handoffs");
      return { id: ID, expiresAt: "2026-12-06T00:00:00.000Z" };
    });
    await handoffCommand("API_KEY", { expires: "1h" });
    const printed = out.join("\n");
    expect(printed).toContain(`${API}/h/${ID}#`);
    expect(printed).toContain("works once");
    expect(printed).toContain("Anyone with the link can open it once");
    expect(printed).not.toContain(SECRET);
  });

  it("refuses server tokens and Read-only contexts", async () => {
    setTty(true);
    tokenKind = "server";
    await expect(handoffCommand("API_KEY", {})).rejects.toThrow("Server tokens cannot make handoff links");
    tokenKind = "folder";
    protection = "locked";
    await expect(handoffCommand("API_KEY", {})).rejects.toThrow("is Read-only");
    expect(request).not.toHaveBeenCalled();
  });
});

describe("handoffCommand in a folder without a project", () => {
  beforeEach(() => {
    session = undefined;
    setTty(true);
    request.mockResolvedValue({ id: ID, expiresAt: "2026-12-06T00:00:00.000Z" });
  });

  it("asks for the value, posts to the public route without a token, and never starts setup", async () => {
    await handoffCommand("API_KEY", {});
    expect(ensure).not.toHaveBeenCalled();
    expect(prompted).toHaveBeenCalledTimes(1);
    expect(clients).toEqual([`${API} no-token`]);
    const [method, path, body] = request.mock.calls[0]!;
    expect(method).toBe("POST");
    expect(path).toBe("/api/handoffs");
    expect(JSON.stringify(body)).not.toContain(SECRET);
    const printed = out.join("\n");
    expect(printed).toContain(`${API}/h/${ID}#`);
    expect(printed).toContain("handoff status cannot list");
    expect(printed).toContain("npx getmyenv");
    expect(printed).not.toContain(SECRET);
  });

  it("still needs a terminal", async () => {
    setTty(false);
    await expect(handoffCommand("API_KEY", {})).rejects.toThrow(HANDOFF_NO_TTY);
    expect(prompted).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it("refuses -c and a link longer than a day, before asking for the value", async () => {
    await expect(handoffCommand("API_KEY", { context: "staging" })).rejects.toThrow("no context to read");
    await expect(handoffCommand("API_KEY", { expires: "7d" })).rejects.toThrow("--expires 1h or 24h");
    expect(prompted).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it("refuses a value too long to send without a project", async () => {
    prompted.mockResolvedValueOnce("x".repeat(20_000));
    await expect(handoffCommand("API_KEY", {})).rejects.toThrow("too long to send without a project");
    expect(request).not.toHaveBeenCalled();
  });

  it("handoff status explains instead of starting setup", async () => {
    await handoffStatusCommand({});
    expect(ensure).not.toHaveBeenCalled();
    expect(out.join("\n")).toContain("no getmyenv project");
  });
});

describe("handoffStatusLines", () => {
  it("names only, with opened, expired and waiting states", () => {
    const now = Date.parse("2026-12-05T12:00:00Z");
    const lines = handoffStatusLines(
      [
        { id: "a", name: "A_KEY", createdAt: "2026-12-05T00:00:00Z", expiresAt: "2026-12-06T00:00:00Z", openedAt: "2026-12-05T01:00:00Z" },
        { id: "b", name: "B", createdAt: "2026-12-04T00:00:00Z", expiresAt: "2026-12-05T00:00:00Z", openedAt: null },
        { id: "c", name: "C", createdAt: "2026-12-05T00:00:00Z", expiresAt: "2026-12-06T00:00:00Z", openedAt: null },
      ],
      now
    );
    expect(lines[0]).toMatch(/^A_KEY .*opened/);
    expect(lines[1]).toMatch(/expired .*not opened/);
    expect(lines[2]).toMatch(/not opened, works until/);
    const [locked] = handoffStatusLines(
      [{ id: "d", name: "D", createdAt: "2026-12-05T00:00:00Z", expiresAt: "2026-12-05T02:00:00Z", openedAt: null, locked: true }],
      now
    );
    expect(locked).toMatch(/too many wrong PINs/);
    expect(handoffStatusLines([])[0]).toContain("No handoff links");
  });
});

describe("receiveCommand", () => {
  const key = new Uint8Array(32).fill(5);
  const link = `${API}/h/${ID}#${Buffer.from(key).toString("base64url")}`;
  const ciphertext = serializePayload(encryptSecret(key, "API_KEY", SECRET));

  it("unlocks first, opens once, stores the value like set and never prints it", async () => {
    request.mockImplementation(async () => {
      order.push("open");
      return { name: "API_KEY", ciphertext };
    });
    await receiveCommand(link, { as: "STRIPE_KEY" });
    expect(order).toEqual(["unlock", "open"]);
    expect(request).toHaveBeenCalledWith("POST", `/api/cli/handoffs/${ID}/open`);
    expect(JSON.stringify(request.mock.calls)).not.toContain(Buffer.from(key).toString("base64url"));
    expect(upload).toHaveBeenCalledTimes(1);
    expect(upload.mock.calls[0]![0].pairs).toEqual({ STRIPE_KEY: SECRET });
    expect(out.join("\n")).not.toContain(SECRET);
    expect(out.join("\n")).toContain("STRIPE_KEY");
  });

  it("warns about a name that changes how programs start, like set and import", async () => {
    const unsafeCipher = serializePayload(encryptSecret(key, "NODE_OPTIONS", SECRET));
    request.mockImplementation(async () => ({ name: "NODE_OPTIONS", ciphertext: unsafeCipher }));
    await receiveCommand(link, {});
    expect(out.join("\n")).toContain("NODE_OPTIONS changes how programs start");
    out.length = 0;
    request.mockImplementation(async () => ({ name: "API_KEY", ciphertext }));
    await receiveCommand(link, { as: "LD_PRELOAD" });
    expect(out.join("\n")).toContain("LD_PRELOAD changes how programs start");
  });

  it("refuses Read-only contexts before opening the link", async () => {
    protection = "locked";
    await expect(receiveCommand(link, {})).rejects.toThrow("is Read-only");
    expect(request).not.toHaveBeenCalled();
  });

  it("never sends the token to another site", async () => {
    await expect(receiveCommand(link.replace(API, "https://evil.test"), {})).rejects.toThrow(
      "This link is from https://evil.test"
    );
    expect(request).not.toHaveBeenCalled();
  });

  describe("with a PIN", () => {
    const PIN = "246810";
    const pinKeys = deriveHandoffPinKeys(key, PIN);
    const pinCiphertext = serializePayload(encryptSecret(pinKeys.key, "API_KEY", SECRET));

    async function pinServer(right = PIN) {
      const { ApiError } = await import("../lib/api.js");
      const goodVerifier = deriveHandoffPinKeys(key, right).verifier;
      let left = 5;
      request.mockImplementation(async (_m: string, _p: string, body?: { pinVerifier?: string }) => {
        if (!body?.pinVerifier) throw new ApiError("needs a PIN", 403, "pin_required");
        if (body.pinVerifier === goodVerifier) return { name: "API_KEY", ciphertext: pinCiphertext };
        left -= 1;
        if (left === 0) throw new ApiError("Too many wrong PINs. The value is deleted.", 404, "handoff_gone");
        throw new ApiError(`Wrong PIN. ${left} tries left`, 403, "pin_wrong");
      });
    }

    it("asks for the PIN, retries a wrong one, and decrypts with the key and the PIN", async () => {
      setTty(true);
      await pinServer();
      prompted.mockResolvedValueOnce("12").mockResolvedValueOnce("111111").mockResolvedValueOnce("246 810");
      await receiveCommand(link, {});
      // "12" is not a PIN: no request. Then one wrong and one right.
      expect(request).toHaveBeenCalledTimes(3);
      expect(request.mock.calls[0]).toEqual(["POST", `/api/cli/handoffs/${ID}/open`]);
      expect(request.mock.calls[2]![2]).toEqual({ pinVerifier: pinKeys.verifier });
      expect(JSON.stringify(request.mock.calls)).not.toContain(PIN);
      expect(upload.mock.calls[0]![0].pairs).toEqual({ API_KEY: SECRET });
      expect(out.join("\n")).toContain("Wrong PIN. 4 tries left");
      expect(out.join("\n")).not.toContain(SECRET);
    });

    it("stops when too many wrong PINs deleted the value", async () => {
      setTty(true);
      await pinServer();
      prompted.mockResolvedValue("000000");
      await expect(receiveCommand(link, {})).rejects.toThrow("Too many wrong PINs");
      expect(upload).not.toHaveBeenCalled();
      expect(request).toHaveBeenCalledTimes(6);
    });

    it("without a terminal, says so instead of waiting, and uses no try", async () => {
      setTty(false);
      await pinServer();
      await expect(receiveCommand(link, {})).rejects.toThrow("needs a PIN");
      expect(request).toHaveBeenCalledTimes(1);
      expect(prompted).not.toHaveBeenCalled();
    });
  });

  it("says an opened or expired link is gone", async () => {
    const { ApiError } = await import("../lib/api.js");
    request.mockRejectedValue(new ApiError("gone", 404, "handoff_gone"));
    await expect(receiveCommand(link, {})).rejects.toThrow("already opened, has expired");
    expect(upload).not.toHaveBeenCalled();
  });
});

describe("receive to a command (-- <command>)", () => {
  const key = new Uint8Array(32).fill(7);
  const link = `${API}/h/${ID}#${Buffer.from(key).toString("base64url")}`;
  const ciphertext = serializePayload(encryptSecret(key, "DEVTO_API_KEY", SECRET));
  const serves = () =>
    request.mockImplementation(async () => {
      order.push("open");
      return { name: "DEVTO_API_KEY", ciphertext };
    });

  it("needs no project: no token, no guest project, nothing stored or printed, the value goes only to the command", async () => {
    session = undefined;
    serves();
    await receiveCommand(link, {}, ["node", "deploy.js"]);
    expect(ensure).not.toHaveBeenCalled();
    expect(writeKey).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
    expect(clients).toEqual([`${API} no-token`]);
    expect(request).toHaveBeenCalledWith("POST", `/api/cli/handoffs/${ID}/open`);
    expect(JSON.stringify(request.mock.calls)).not.toContain(Buffer.from(key).toString("base64url"));
    expect(delivered).toHaveBeenCalledTimes(1);
    expect(delivered.mock.calls[0]![0]).toEqual({ DEVTO_API_KEY: SECRET });
    expect(delivered.mock.calls[0]![1]).toEqual(["node", "deploy.js"]);
    expect(out.join("\n")).not.toContain(SECRET);
    expect(process.exitCode).toBe(0);
  });

  it("does not touch the folder's project even when it has one", async () => {
    serves();
    await receiveCommand(link, { as: "API_TOKEN" }, ["node", "deploy.js"]);
    expect(ensure).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
    expect(delivered.mock.calls[0]![0]).toEqual({ API_TOKEN: SECRET });
  });

  it("reads the link from the clipboard, so it never goes through a chat or a command line", async () => {
    session = undefined;
    clipboardText = `  ${link}\n`;
    serves();
    await receiveCommand(undefined, { clipboard: true }, ["node", "deploy.js"]);
    expect(request).toHaveBeenCalledWith("POST", `/api/cli/handoffs/${ID}/open`);
    expect(delivered.mock.calls[0]![0]).toEqual({ DEVTO_API_KEY: SECRET });
  });

  it("refuses a link and --clipboard together, and an empty clipboard, before opening anything", async () => {
    await expect(receiveCommand(link, { clipboard: true }, ["x"])).rejects.toThrow("not both");
    await expect(receiveCommand(undefined, { clipboard: true }, ["x"])).rejects.toThrow("clipboard is empty");
    await expect(receiveCommand(undefined, {}, ["x"])).rejects.toThrow("--clipboard");
    expect(request).not.toHaveBeenCalled();
  });

  it("only talks to this CLI's own server, never a host from the link", async () => {
    session = undefined;
    await expect(receiveCommand(link.replace(API, "https://evil.test"), {}, ["x"])).rejects.toThrow("This link is from https://evil.test");
    expect(request).not.toHaveBeenCalled();
    expect(delivered).not.toHaveBeenCalled();
  });

  it("refuses -c, and an unsafe --as name, before the link is used", async () => {
    await expect(receiveCommand(link, { context: "staging" }, ["x"])).rejects.toThrow("Drop -c");
    await expect(receiveCommand(link, { as: "NODE_OPTIONS" }, ["x"])).rejects.toThrow("The link still works");
    expect(request).not.toHaveBeenCalled();
  });

  it("refuses an unsafe sent name, and says the link is used", async () => {
    request.mockResolvedValue({ name: "NODE_OPTIONS", ciphertext: serializePayload(encryptSecret(key, "NODE_OPTIONS", SECRET)) });
    await expect(receiveCommand(link, {}, ["x"])).rejects.toThrow("The link is used now");
    expect(delivered).not.toHaveBeenCalled();
  });

  it("passes the command's exit code on, and says the link is used", async () => {
    serves();
    delivered.mockResolvedValue(3);
    await receiveCommand(link, {}, ["node", "deploy.js"]);
    expect(process.exitCode).toBe(3);
    expect(out.join("\n")).toContain("exited with 3");
    expect(out.join("\n")).not.toContain(SECRET);
  });

  it("--stdin without a command is refused", async () => {
    await expect(receiveCommand(link, { stdin: true })).rejects.toThrow("Put the command after --");
    expect(request).not.toHaveBeenCalled();
  });
});
