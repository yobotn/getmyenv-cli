import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { describePushDestination, pushDestinationUrl, pushShortLabel, pushTargetFlag } from "@getmyenv/shared";
import { buildPlan } from "../commands/push.js";
import { BULK_MAX, createCloudflareAdapter, isCloudflareReserved } from "./cloudflare.js";

const ACCOUNT = "0123456789abcdef0123456789abcdef";
const OTHER = "fedcba9876543210fedcba9876543210";
const SECRET = "sk_live_cloudflare_secret_9f3a";

type Call = { method: string; url: string; body: unknown; type?: string };
type Reply = { status?: number; json?: unknown; headers?: Record<string, string> };

function mockFetch(routes: Array<[string, string | RegExp, (body: unknown, n: number) => Reply]>) {
  const calls: Call[] = [];
  const hits = new Map<number, number>();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      const method = init.method ?? "GET";
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      const type = (init.headers as Record<string, string> | undefined)?.["content-type"];
      calls.push({ method, url, body, type });
      expect(init.redirect).toBe("error");
      expect((init.headers as Record<string, string>).authorization).toBe("Bearer cf_tok");
      const i = routes.findIndex(([m, p]) => m === method && (typeof p === "string" ? url.includes(p) : p.test(url)));
      if (i < 0) {
        return new Response(JSON.stringify({ success: false, errors: [{ code: 7003, message: "no route" }] }), { status: 404 });
      }
      const n = (hits.get(i) ?? 0) + 1;
      hits.set(i, n);
      const out = routes[i]![2](body, n);
      return new Response(out.json === undefined ? "" : JSON.stringify(out.json), {
        status: out.status ?? 200,
        headers: out.headers,
      });
    })
  );
  return calls;
}

const ok = (result: unknown): Reply => ({ json: { success: true, errors: [], messages: [], result } });
const fail = (status: number, code: number, message: string, headers?: Record<string, string>): Reply => ({
  status,
  json: { success: false, errors: [{ code, message }], messages: [], result: null },
  headers,
});

function workerDir(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gme-cf-"));
  for (const [rel, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, rel), text);
  return dir;
}

const TOML = `name = "api"
account_id = "${ACCOUNT}"
[vars]
LOG_LEVEL = "info"
[env.staging]
[env.staging.vars]
LOG_LEVEL = "debug"
`;

const adapter = (over: Partial<Parameters<typeof createCloudflareAdapter>[0]> = {}) =>
  createCloudflareAdapter({
    token: "cf_tok",
    contextSlug: "staging",
    cwd: workerDir({ "wrangler.toml": TOML }),
    accountIdEnv: "",
    sleep: async () => undefined,
    ...over,
  });

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("cloudflare push", () => {
  it("picks the env named like the context, writes one merge-patch and never sends a value elsewhere", async () => {
    const calls = mockFetch([
      ["GET", `/accounts/${ACCOUNT}/workers/scripts/api-staging/secrets`, () =>
        ok([
          { name: "API_KEY", type: "secret_text" },
          { name: "MANAGED_ELSEWHERE", type: "secret_text" },
          { name: "OLD", type: "secret_text" },
          { name: "SIGNING_KEY", type: "secret_key" },
        ])],
      ["PATCH", "/secrets-bulk", () => ok({})],
    ]);
    const a = adapter();
    const dest = await a.destination();
    expect(dest).toMatchObject({
      provider: "cloudflare",
      externalName: "api-staging",
      ownerSlug: ACCOUNT,
      target: "staging",
      externalId: `${ACCOUNT}_api-staging`,
    });
    expect(describePushDestination(dest)).toBe("Cloudflare Worker api-staging (env staging)");

    const remote = await a.remoteNames();
    // Crypto keys are not text: never listed as ours to update or prune.
    expect(remote.sort()).toEqual(["API_KEY", "MANAGED_ELSEWHERE", "OLD"]);

    const values = { API_KEY: SECRET, NEW_ONE: "n", LOG_LEVEL: "x", CLOUDFLARE_API_TOKEN: "t", SIGNING_KEY: "k" };
    const { skip } = a.check(values);
    expect(skip.map((s) => s.name)).toEqual(["LOG_LEVEL"]);
    const kept = Object.fromEntries(Object.entries(values).filter(([n]) => n !== "LOG_LEVEL"));
    // Without --prune, OLD and MANAGED_ELSEWHERE stay: they are left out of the patch.
    const plan = buildPlan(a, kept, remote, false);
    expect(plan.reserved).toEqual(["CLOUDFLARE_API_TOKEN"]);
    expect(plan.upserts.map((u) => [u.name, u.type, u.change])).toEqual([
      ["API_KEY", "sensitive", "update"],
      ["NEW_ONE", "sensitive", "add"],
      ["SIGNING_KEY", "sensitive", "add"],
    ]);
    const notes = a.planNotes(plan.upserts).join("\n");
    expect(notes).toContain("Worker api-staging in account");
    expect(notes).toContain("named like the context");

    const res = await a.apply(plan.upserts, plan.prune);
    expect(res.written.map((w) => w.name)).toEqual(["API_KEY", "NEW_ONE"]);
    expect(res.notWritten.map((w) => w.name)).toEqual(["SIGNING_KEY"]);

    const writes = calls.filter((c) => c.method !== "GET");
    expect(writes).toHaveLength(1);
    expect(writes[0]!.type).toBe("application/merge-patch+json");
    expect(writes[0]!.url).toBe(
      `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/workers/scripts/api-staging/secrets-bulk`
    );
    expect(writes[0]!.body).toEqual({
      secrets: {
        API_KEY: { name: "API_KEY", text: SECRET, type: "secret_text" },
        NEW_ONE: { name: "NEW_ONE", text: "n", type: "secret_text" },
      },
    });
    for (const c of calls) expect(c.url).not.toContain(SECRET);
    expect(JSON.stringify(res)).not.toContain(SECRET);
  });

  it("prunes with null, and only names the context does not have", async () => {
    const calls = mockFetch([
      ["GET", "/secrets", () => ok([{ name: "API_KEY", type: "secret_text" }, { name: "OLD", type: "secret_text" }])],
      ["PATCH", "/secrets-bulk", () => ok({})],
    ]);
    const a = adapter({ env: "" });
    expect((await a.destination()).externalName).toBe("api");
    const plan = buildPlan(a, { API_KEY: "v" }, await a.remoteNames(), true);
    expect(plan.prune).toEqual(["OLD"]);
    const res = await a.apply(plan.upserts, plan.prune);
    expect(res.pruned).toEqual(["OLD"]);
    expect(calls.find((c) => c.method === "PATCH")!.body).toEqual({
      secrets: { API_KEY: { name: "API_KEY", text: "v", type: "secret_text" }, OLD: null },
    });
  });

  it("refuses to guess an environment, and accounts that disagree", async () => {
    mockFetch([]);
    await expect(adapter({ contextSlug: "development" }).destination()).rejects.toThrow(/none is named development/);
    await expect(adapter({ accountIdEnv: OTHER }).destination()).rejects.toThrow(/name different accounts/);
    await expect(adapter({ accountIdEnv: "nope" }).destination()).rejects.toThrow(/32 hex/);
  });

  it("finds the one account the token sees, and lists them when there are several", async () => {
    const cwd = workerDir({ "wrangler.jsonc": '{ "name": "api" } // no account_id' });
    mockFetch([
      ["GET", "/accounts?per_page=50", () => ok([{ id: ACCOUNT, name: "Acme" }])],
      ["GET", `/accounts/${ACCOUNT}/workers/scripts/api/secrets`, () => ok([])],
    ]);
    const dest = await adapter({ cwd, contextSlug: "production" }).destination();
    expect(dest.ownerSlug).toBe(ACCOUNT);
    expect(dest.target).toBe("top-level");

    mockFetch([["GET", "/accounts?per_page=50", () => ok([{ id: ACCOUNT, name: "Acme" }, { id: OTHER, name: "Side" }])]]);
    await expect(adapter({ cwd, contextSlug: "production" }).destination()).rejects.toThrow(
      new RegExp(`more than one Cloudflare account: ${ACCOUNT} \\(Acme\\), ${OTHER} \\(Side\\)`)
    );
  });

  it("says to deploy first when the Worker does not exist, and never uploads code", async () => {
    const calls = mockFetch([["GET", "/secrets", () => fail(404, 10007, "workers.api.error.script_not_found")]]);
    await expect(adapter().destination()).rejects.toThrow(/No Worker named api-staging.*npx wrangler deploy --env staging/);
    expect(calls.every((c) => c.method === "GET")).toBe(true);
  });

  it("explains a token without Workers permissions", async () => {
    mockFetch([["GET", "/secrets", () => fail(403, 10000, "Authentication error")]]);
    await expect(adapter().destination()).rejects.toThrow(/refused the token \(403\).*Workers Scripts: Edit/);
  });

  it("points a refused Wrangler login at wrangler login, not at token permissions", async () => {
    mockFetch([["GET", "/secrets", () => fail(403, 10000, "Authentication error")]]);
    await expect(adapter({ viaWrangler: true }).destination()).rejects.toThrow(/Wrangler login.*npx wrangler login/);
  });

  it("waits out a short Retry-After, and stops on a long one", async () => {
    const waits: number[] = [];
    mockFetch([
      ["GET", "/secrets", () => ok([])],
      ["PATCH", "/secrets-bulk", (_b, n) => (n === 1 ? fail(429, 971, "rate limited", { "retry-after": "2" }) : ok({}))],
    ]);
    const a = adapter({ sleep: async (ms) => void waits.push(ms) });
    await a.destination();
    const res = await a.apply([{ name: "A", value: "1", type: "sensitive", change: "add" }], []);
    expect(res.written).toEqual([{ name: "A", type: "sensitive" }]);
    expect(waits).toEqual([2000]);

    mockFetch([
      ["GET", "/secrets", () => ok([])],
      ["PATCH", "/secrets-bulk", () => fail(429, 971, "rate limited", { "retry-after": "300" })],
    ]);
    const b = adapter();
    await b.destination();
    const res2 = await b.apply([{ name: "A", value: "1", type: "sensitive", change: "add" }], []);
    expect(res2.written).toEqual([]);
    expect(res2.notWritten[0]!.reason).toMatch(/rate limiting this token for 5 min/);
  });

  it("explains a gradual deployment in progress", async () => {
    mockFetch([
      ["GET", "/secrets", () => ok([])],
      ["PATCH", "/secrets-bulk", () => fail(400, 10215, "latest version not deployed")],
    ]);
    const a = adapter();
    await a.destination();
    const res = await a.apply([{ name: "A", value: "1", type: "sensitive", change: "add" }], []);
    expect(res.notWritten[0]!.reason).toMatch(/npx wrangler versions deploy --env staging/);
  });

  it("splits large pushes and stops sending after a failed request", async () => {
    const calls = mockFetch([
      ["GET", "/secrets", () => ok([])],
      ["PATCH", "/secrets-bulk", (_b, n) => (n === 1 ? ok({}) : fail(400, 10021, "binding validation failed"))],
    ]);
    const a = adapter();
    await a.destination();
    const upserts = Array.from({ length: BULK_MAX * 2 + 5 }, (_, i) => ({
      name: `K${String(i).padStart(3, "0")}`,
      value: "v",
      type: "sensitive" as const,
      change: "add" as const,
    }));
    const res = await a.apply(upserts, []);
    expect(res.written).toHaveLength(BULK_MAX);
    expect(res.notWritten).toHaveLength(BULK_MAX + 5);
    expect(res.notWritten.at(-1)!.reason).toBe("not sent after the error above");
    expect(calls.filter((c) => c.method === "PATCH")).toHaveLength(2);
  });

  it("skips values over 5 KB and warns past the Free variable count", async () => {
    mockFetch([["GET", "/secrets", () => ok(Array.from({ length: 60 }, (_, i) => ({ name: `R${i}`, type: "secret_text" })))]]);
    const a = adapter();
    await a.destination();
    expect(a.check({ BIG: "x".repeat(5 * 1024 + 1), OK: "y" }).skip.map((s) => s.name)).toEqual(["BIG"]);
    const plan = buildPlan(a, { A: "1", B: "2", C: "3", D: "4", E: "5" }, await a.remoteNames(), false);
    expect(a.planNotes(plan.upserts).join("\n")).toMatch(/66 variables. Cloudflare allows 64 on the Free plan/);
  });

  it("reserves Wrangler's own settings", () => {
    expect(isCloudflareReserved("CLOUDFLARE_API_TOKEN")).toBe(true);
    expect(isCloudflareReserved("WRANGLER_LOG")).toBe(true);
    expect(isCloudflareReserved("CLOUDFLARE_ZONE_ID")).toBe(false);
    expect(isCloudflareReserved("STRIPE_SECRET_KEY")).toBe(false);
  });

  it("builds dashboard links, labels and the push flag", () => {
    expect(pushDestinationUrl("cloudflare", ACCOUNT, "api-staging")).toBe(
      `https://dash.cloudflare.com/${ACCOUNT}/workers/services/view/api-staging/production/settings`
    );
    expect(pushDestinationUrl("cloudflare", "evil.com", "api")).toBeNull();
    expect(pushShortLabel({ provider: "cloudflare", ownerSlug: ACCOUNT, externalName: "api", target: "top-level" })).toBe(
      "api · top level"
    );
    expect(pushTargetFlag("cloudflare", "top-level")).toBe(" --env=");
    expect(pushTargetFlag("cloudflare", "staging")).toBe(" --env staging");
    expect(pushTargetFlag("vercel", "production")).toBe("");
    expect(pushTargetFlag("netlify", "dev")).toBe(" --target dev");
  });
});
