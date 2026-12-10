/**
 * CLI API client. Never prints plaintext values.
 */

import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import type { NewMachinePolicy } from "@getmyenv/shared";
import { readFolderToken, readFolderTokenLenient } from "./credentials.js";
import { needsServerConfirm, normalizeApiBase, pickApiUrl } from "./api-url.js";
import { getProjectRoot, promptConfirm } from "./fs.js";
import { isTrustedServer, rememberServer } from "./trusted-servers.js";
import { plainDeep, plainText } from "./terminal-text.js";

/** From package.json, which ships with the package: src/lib and dist/lib are both two levels down. */
export const CLI_VERSION: string = (
  createRequire(import.meta.url)("../../package.json") as { version: string }
).version;

export { isDefaultApiUrl, parseSafeUrl } from "./api-url.js";

/** Short on purpose: a stuck process keeps npx's cache lock, so a second `npx getmyenv` waits silently. */
export const API_TIMEOUT_MS = 8_000;
/** A request still running after this prints one "Contacting" line on stderr. */
export const CONTACTING_AFTER_MS = 1_000;

let contactingPrinted = false;

/** Error thrown when a request runs past `API_TIMEOUT_MS`, headers and body together. */
export class RequestTimeoutError extends Error {
  constructor() {
    super("timed out");
    this.name = "TimeoutError";
  }
}

/**
 * Runs `work` with an abort signal and a hard deadline. The deadline rejects even
 * if the socket ignores the abort, and covers reading the body, not only the
 * headers. Timers are cleared when `work` settles, so nothing outlives the request.
 */
export async function withDeadline<T>(
  work: (signal: AbortSignal) => Promise<T>,
  opts: { timeoutMs?: number; contacting?: string } = {}
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? API_TIMEOUT_MS;
  const controller = new AbortController();
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let contacting: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    deadline = setTimeout(() => {
      const err = new RequestTimeoutError();
      controller.abort(err);
      reject(err);
    }, timeoutMs);
  });
  if (opts.contacting && !contactingPrinted) {
    const origin = opts.contacting;
    contacting = setTimeout(() => {
      contactingPrinted = true;
      process.stderr.write(`Contacting ${origin}...\n`);
    }, CONTACTING_AFTER_MS);
    contacting.unref?.();
  }
  try {
    const running = work(controller.signal);
    // After the deadline wins, the aborted work still rejects. Nobody awaits it then.
    running.catch(() => {});
    return await Promise.race([running, timedOut]);
  } finally {
    clearTimeout(deadline);
    clearTimeout(contacting);
  }
}

/** Test hook: lets the "Contacting" line print again. */
export function resetContactingForTests(): void {
  contactingPrinted = false;
}

export type Protection = "open" | "locked";
export type ValueStatus = "set" | "expiring_soon" | "expired" | "missing";

export type ContextInfo = {
  id: number;
  slug: string;
  name: string;
  protection: Protection;
};

export type WhoamiResponse = {
  project: { id: string; name: string };
  /** A Vault password (or guest passphrase) is set for this token's holder. */
  vaultSet: boolean;
  token: {
    kind: "folder" | "guest" | "server";
    label: string | null;
    /** Server tokens: the one read-only context they read. */
    context: string | null;
    allowedCidrs: string[];
    /** Server tokens: what happens when an untrusted machine reads. Null for other tokens. */
    newMachinePolicy: NewMachinePolicy | null;
    /** Folder token of a member on a shared project. Sees only the contexts shared with them. */
    member?: boolean;
  };
  user: { email: string } | null;
  isGuest: boolean;
  guestExpiresAt: string | null;
  contexts: ContextInfo[];
  keys: Array<{ name: string; status: Record<string, ValueStatus> }>;
  /** Owner only: contexts whose key someone who left still holds. Older servers leave it out. */
  rotationNeeded?: string[];
};

export class ApiError extends Error {
  status: number;
  /** Machine-readable reason from the server, like `token_ended`. */
  code?: string;
  /** What to do next, from the server. Printed under the message. */
  hint?: string;
  /** The whole error body, for fields one command reads, like `attemptsLeft`. */
  body?: Record<string, unknown>;
  constructor(message: string, status: number, code?: string, hint?: string, body?: Record<string, unknown>) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.hint = hint;
    this.body = body;
  }
}

/** The lines the CLI prints for a failed command: the message, then the server's hint. */
export function cliErrorLines(err: unknown): string[] {
  const message = plainText(err instanceof Error ? err.message : "Unexpected error");
  const lines = [message];
  const hint = err instanceof ApiError && err.hint ? plainText(err.hint).trim() : undefined;
  if (hint && !message.includes(hint)) lines.push(hint);
  return lines;
}

/**
 * With GETMYENV_TOKEN set, token.json is not where the token came from, so its
 * apiUrl is not trusted: a committed token.json must not send the token elsewhere.
 * Set GETMYENV_API_URL with GETMYENV_TOKEN to use another server.
 */
export function resolveApiUrl(cliOverride?: string): string {
  const envToken = Boolean(process.env.GETMYENV_TOKEN?.trim());
  return pickApiUrl({
    override: cliOverride,
    env: process.env.GETMYENV_API_URL,
    tokenFile: envToken ? undefined : readFolderTokenLenient()?.apiUrl,
    tokenRoot: getProjectRoot(),
  });
}

/**
 * The server this folder's token.json names, when it is not getmyenv.com or
 * this machine and this machine has not confirmed it yet. Null otherwise.
 */
export function unconfirmedFolderServer(cliOverride?: string): string | null {
  if (cliOverride?.trim() || process.env.GETMYENV_API_URL?.trim() || process.env.GETMYENV_TOKEN?.trim()) return null;
  const raw = readFolderTokenLenient()?.apiUrl;
  if (!raw || !needsServerConfirm(raw)) return null;
  const base = normalizeApiBase(raw);
  return isTrustedServer(getProjectRoot(), base) ? null : base;
}

/**
 * Before a command runs: a token.json that sends everything to another
 * server is confirmed once in a terminal, and remembered for this folder.
 * Without a terminal nothing is asked, and `resolveApiUrl` refuses it, so an
 * agent can never be sent to another server by a file in the folder.
 */
export async function confirmFolderServer(cliOverride?: string): Promise<void> {
  const base = unconfirmedFolderServer(cliOverride);
  if (!base || !process.stdin.isTTY) return;
  console.error(
    `This folder's .getmyenv/token.json sends everything to ${base}, not getmyenv.com. Values, and the keys that open them, would go there.`
  );
  const ok = await promptConfirm(`Did you set up ${base} for this folder yourself?`, { defaultYes: false });
  if (!ok) throw new Error("Not used. To remove it: npx getmyenv unlink --local");
  rememberServer(getProjectRoot(), base);
}

export class ApiClient {
  constructor(
    private baseUrl: string,
    private token?: string
  ) {}

  /** The server this client talks to. */
  get apiBase(): string {
    return this.baseUrl;
  }

  /** SHA-256 hex of the bearer token, for machine proofs. Empty without a token. */
  bearerHash(): string {
    return this.token ? createHash("sha256").update(this.token).digest("hex") : "";
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    const h: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
      "X-Getmyenv-CLI-Version": CLI_VERSION,
      ...extra,
    };
    if (this.token) h.Authorization = `Bearer ${this.token}`;
    return h;
  }

  async request<T>(
    method: string,
    path: string,
    body?: unknown,
    extraHeaders?: Record<string, string>
  ): Promise<T> {
    const url = `${this.baseUrl.replace(/\/$/, "")}${path}`;
    let origin = this.baseUrl;
    try {
      origin = new URL(url).origin;
    } catch {
      /* keep baseUrl */
    }
    try {
      return await withDeadline(
        async (signal) => {
          let res: Response;
          try {
            res = await fetch(url, {
              method,
              headers: this.headers(extraHeaders),
              body: body === undefined ? undefined : JSON.stringify(body),
              // The token must never follow a redirect to another host.
              redirect: "error",
              signal,
            });
          } catch (err) {
            throw networkError(
              err,
              `Could not reach ${this.baseUrl}. Check your connection, or the API URL (GETMYENV_API_URL or --api-url).`
            );
          }
          if (!res.ok) {
            let serverMessage: string | undefined;
            let code: string | undefined;
            let hint: string | undefined;
            let errorBody: Record<string, unknown> | undefined;
            try {
              const data = (await res.json()) as { error?: string; code?: unknown; hint?: unknown };
              if (data && typeof data === "object") errorBody = data as Record<string, unknown>;
              serverMessage = data.error;
              if (typeof data.code === "string") code = data.code;
              if (typeof data.hint === "string" && data.hint.trim()) hint = data.hint.trim();
            } catch {
              /* ignore */
            }
            if (res.status >= 500) {
              // A server error keeps the generic line, with no hint.
              throw new ApiError(
                `The getmyenv server had an error (HTTP ${res.status}). Try again in a moment.`,
                res.status,
                code
              );
            }
            throw new ApiError(serverMessage ?? `HTTP ${res.status}`, res.status, code, hint, errorBody);
          }
          if (res.status === 204) return undefined as T;
          try {
            // Names, labels and notes from the server are printed by many commands. Responses
            // hold ciphertext and names, never plaintext values, so nothing here needs them.
            return plainDeep(await res.json()) as T;
          } catch (err) {
            throw networkError(
              err,
              `The connection to ${this.baseUrl} closed before the answer arrived. Try again in a moment.`
            );
          }
        },
        { contacting: origin }
      );
    } catch (err) {
      if (err instanceof RequestTimeoutError) throw networkError(err, "");
      throw err;
    }
  }
}

function networkError(err: unknown, fallback: string): ApiError {
  if (err instanceof Error && err.name === "TimeoutError") {
    return new ApiError(
      `The getmyenv server did not answer within ${API_TIMEOUT_MS / 1000} seconds. Try again in a moment.`,
      0,
      "timeout"
    );
  }
  return new ApiError(fallback, 0);
}

/**
 * Env / folder token only, no prompt. A server token is `auth.privateKey`:
 * only the auth part is sent. The private key never leaves this machine.
 */
export function getSessionToken(): string | undefined {
  const env = process.env.GETMYENV_TOKEN?.trim();
  if (env) return env.split(".")[0];
  return readFolderToken()?.token;
}