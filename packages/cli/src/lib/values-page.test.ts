import http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startValuesPage, type SubmitOutcome, type ValuesPage, type ValuesPageOpts } from "./values-page.js";

const VALUE = "sk_live_fixture_value_4242424242";
const PASSWORD = "fixture vault password 77";

type Reply = { status: number; body: string; headers: http.IncomingHttpHeaders };

/** Plain node:http, so the Host and Origin headers are exactly what the test sets. */
function request(
  url: string,
  opts: { method?: string; host?: string; origin?: string | null; form?: Record<string, string> } = {}
): Promise<Reply> {
  const u = new URL(url);
  const body = opts.form ? new URLSearchParams(opts.form).toString() : undefined;
  const headers: Record<string, string> = { Host: opts.host ?? u.host };
  if (body !== undefined) headers["Content-Type"] = "application/x-www-form-urlencoded";
  const origin = opts.origin === undefined ? `http://${u.host}` : opts.origin;
  if (origin !== null && (opts.method ?? "GET") === "POST") headers.Origin = origin;
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port: Number(u.port), path: u.pathname, method: opts.method ?? "GET", headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8"), headers: res.headers }));
      }
    );
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

let pages: ValuesPage[] = [];

async function start(over: Partial<ValuesPageOpts> = {}) {
  const submit = vi.fn(async (values: Record<string, string>): Promise<SubmitOutcome> => ({ ok: true, set: Object.keys(values) }));
  const page = await startValuesPage({
    projectName: "Demo",
    context: "production",
    names: ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_EMAIL"],
    askPassword: false,
    ttlMs: 60_000,
    maxAttempts: 3,
    submit,
    ...over,
  });
  pages.push(page);
  return { page, submit: (over.submit as typeof submit | undefined) ?? submit };
}

afterEach(() => {
  for (const p of pages) p.close();
  pages = [];
});

describe("values page", () => {
  it("binds 127.0.0.1 and serves the form with strict headers and no script", async () => {
    const { page } = await start();
    expect(page.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v\/[A-Za-z0-9_-]{43}$/);
    const res = await request(page.url);
    expect(res.status).toBe(200);
    expect(res.body).toContain("CLOUDFLARE_API_TOKEN");
    expect(res.body).toContain('type="password"');
    expect(res.body).not.toContain("<script");
    expect(res.body).not.toContain("Vault password");
    expect(res.headers["content-security-policy"]).toContain("default-src 'none'");
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("refuses another Host header, a wrong token and a POST without its own Origin", async () => {
    const { page, submit } = await start();
    expect((await request(page.url, { host: "evil.example:80" })).status).toBe(421);
    expect((await request(page.url, { host: "localhost:" + new URL(page.url).port })).status).toBe(421);
    expect((await request(page.url.slice(0, -4) + "AAAA")).status).toBe(404);
    const form = { "v:CLOUDFLARE_API_TOKEN": VALUE };
    expect((await request(page.url, { method: "POST", form, origin: "https://evil.example" })).status).toBe(403);
    expect((await request(page.url, { method: "POST", form, origin: null })).status).toBe(403);
    expect(submit).not.toHaveBeenCalled();
  });

  it("submits only the asked names, skips empty fields, and closes after one success", async () => {
    const { page, submit } = await start();
    const res = await request(page.url, {
      method: "POST",
      form: { "v:CLOUDFLARE_API_TOKEN": VALUE, "v:CLOUDFLARE_EMAIL": "", "v:OTHER_NAME": "x" },
    });
    expect(res.status).toBe(200);
    expect(res.body).toContain("1 value saved");
    expect(res.body).not.toContain(VALUE);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit.mock.calls[0]![0]).toEqual({ CLOUDFLARE_API_TOKEN: VALUE });
    await page.closed;
    await expect(request(page.url)).rejects.toThrow();
  });

  it("asks for at least one value without calling submit", async () => {
    const { page, submit } = await start();
    const res = await request(page.url, { method: "POST", form: { "v:CLOUDFLARE_API_TOKEN": "" } });
    expect(res.body).toContain("Type at least one value.");
    expect(submit).not.toHaveBeenCalled();
  });

  it("shows the Vault password field when the machine is not unlocked, and never fills values back in", async () => {
    const submit = vi.fn(async (_v: Record<string, string>, password: string): Promise<SubmitOutcome> =>
      password ? { ok: true, set: ["CLOUDFLARE_API_TOKEN"] } : { ok: false, kind: "password_needed" }
    );
    const { page } = await start({ submit });
    const first = await request(page.url, { method: "POST", form: { "v:CLOUDFLARE_API_TOKEN": VALUE } });
    expect(first.body).toContain("Vault password");
    expect(first.body).not.toContain(VALUE);
    const second = await request(page.url, {
      method: "POST",
      form: { "v:CLOUDFLARE_API_TOKEN": VALUE, vault_password: PASSWORD },
    });
    expect(second.body).toContain("1 value saved");
    expect(second.body).not.toContain(PASSWORD);
    expect(submit.mock.calls[1]![1]).toBe(PASSWORD);
  });

  it("closes after the allowed wrong Vault passwords", async () => {
    const submit = vi.fn(async (): Promise<SubmitOutcome> => ({ ok: false, kind: "wrong_password" }));
    const { page } = await start({ submit, askPassword: true, maxAttempts: 2 });
    const form = { "v:CLOUDFLARE_API_TOKEN": VALUE, vault_password: PASSWORD };
    const first = await request(page.url, { method: "POST", form });
    expect(first.body).toContain("Wrong Vault password. 1 try left.");
    const second = await request(page.url, { method: "POST", form });
    expect(second.status).toBe(403);
    expect(second.body).toContain("Too many wrong Vault passwords");
    await page.closed;
    expect(submit).toHaveBeenCalledTimes(2);
  });

  it("refuses everything after it expires", async () => {
    let now = 1_000;
    const { page, submit } = await start({ now: () => now, ttlMs: 500 });
    now = 2_000;
    const res = await request(page.url, { method: "POST", form: { "v:CLOUDFLARE_API_TOKEN": VALUE } });
    expect(res.status).toBe(410);
    expect(submit).not.toHaveBeenCalled();
    await page.closed;
  });

  it("escapes names and the project name in the page", async () => {
    const { page } = await start({ projectName: '<img src=x onerror="1">' });
    const res = await request(page.url);
    expect(res.body).not.toContain("<img");
    expect(res.body).toContain("&lt;img");
  });
});
