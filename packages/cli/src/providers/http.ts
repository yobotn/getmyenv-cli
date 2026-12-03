import { withDeadline } from "../lib/api.js";

export class PlatformError extends Error {
  status: number;
  /** The platform's own error code, when it sends one (Cloudflare: errors[0].code). */
  code?: number;
  /** Seconds from a Retry-After header, on 429 and 503. */
  retryAfter?: number;
  constructor(message: string, status: number, extra: { code?: number; retryAfter?: number } = {}) {
    super(message);
    this.status = status;
    this.code = extra.code;
    this.retryAfter = extra.retryAfter;
  }
}

/** Vercel `{ error: { message } }`, Netlify `{ message }`, Cloudflare `{ errors: [{ code, message }] }`. */
function errorDetail(body: unknown): { message: string | null; code?: number } {
  if (!body || typeof body !== "object") return { message: null };
  const b = body as { error?: unknown; message?: unknown; code?: unknown; errors?: unknown };
  if (Array.isArray(b.errors) && b.errors.length > 0) {
    const e = b.errors[0] as { message?: unknown; code?: unknown };
    const code = typeof e.code === "number" ? e.code : undefined;
    if (typeof e.message === "string") return { message: e.message, code };
  }
  if (typeof b.message === "string") return { message: b.message };
  if (b.error && typeof b.error === "object") {
    const e = b.error as { message?: unknown; code?: unknown };
    if (typeof e.message === "string") return { message: e.message };
    if (typeof e.code === "string") return { message: e.code };
  }
  if (typeof b.error === "string") return { message: b.error };
  return { message: null };
}

function retryAfterSeconds(header: string | null): number | undefined {
  if (!header) return undefined;
  const n = Number(header);
  if (Number.isFinite(n) && n >= 0) return n;
  const at = Date.parse(header);
  return Number.isNaN(at) ? undefined : Math.max(0, Math.ceil((at - Date.now()) / 1000));
}

/**
 * One request to a platform API with the user's own token. No redirects,
 * fixed timeout. Error messages never include values we sent.
 */
export async function platformRequest<T>(opts: {
  title: string;
  base: string;
  token: string;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  body?: unknown;
  /** Default application/json. */
  contentType?: string;
  /** Replaces "can reach this project" in the 401/403 message. */
  authHint?: string;
}): Promise<T> {
  let res: Response;
  let text: string;
  try {
    ({ res, text } = await withDeadline(async (signal) => {
      const res = await fetch(`${opts.base}${opts.path}`, {
        method: opts.method,
        headers: {
          authorization: `Bearer ${opts.token}`,
          ...(opts.body !== undefined ? { "content-type": opts.contentType ?? "application/json" } : {}),
        },
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        redirect: "error",
        signal,
      });
      return { res, text: await res.text() };
    }));
  } catch (err) {
    const why = err instanceof Error && err.name === "TimeoutError" ? "timed out" : "is unreachable";
    throw new PlatformError(`${opts.title} ${why}.`, 0);
  }
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }
  if (!res.ok) {
    const detail = errorDetail(parsed);
    const retryAfter = retryAfterSeconds(res.headers.get("retry-after"));
    if (res.status === 401 || res.status === 403) {
      throw new PlatformError(
        `${opts.title} refused the token (${res.status}). Check that it is valid and ${opts.authHint ?? "can reach this project"}.`,
        res.status,
        { code: detail.code }
      );
    }
    const msg = detail.message ?? res.statusText ?? "request failed";
    throw new PlatformError(`${opts.title} returned ${res.status}: ${msg}`, res.status, { code: detail.code, retryAfter });
  }
  return parsed as T;
}
