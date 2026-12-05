import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decryptSecret, encryptSecret, parsePayload, serializePayload } from "@getmyenv/crypto";

const SECRET = ["sk", "live", "handoffTestValue123"].join("_");
const request = vi.fn();
const upload = vi.fn();
const writeKey = vi.fn();
const order: string[] = [];
const ensure = vi.fn();
let tokenKind = "folder";
let protection: "open" | "locked" = "open";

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

const {
  createHandoffLink,
  handoffCommand,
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

  it("says an opened or expired link is gone", async () => {
    const { ApiError } = await import("../lib/api.js");
    request.mockRejectedValue(new ApiError("gone", 404, "handoff_gone"));
    await expect(receiveCommand(link, {})).rejects.toThrow("already opened, has expired");
    expect(upload).not.toHaveBeenCalled();
  });
});
