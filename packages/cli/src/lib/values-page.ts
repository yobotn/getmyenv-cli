import { randomBytes, timingSafeEqual } from "node:crypto";
import http from "node:http";

/**
 * A one-time page on 127.0.0.1 where the human types values for an agent's
 * request_values call. The values go from the browser to this process, which
 * encrypts and uploads them. Nothing is logged and nothing is returned to the agent.
 *
 * The link is passed to the browser on a command line, which other users of
 * the machine can read. So the first browser to open the page claims it with
 * an HttpOnly cookie, and the page then works only with that cookie.
 */

export type SubmitOutcome =
  | { ok: true; set: string[] }
  /** The machine is not unlocked: show the Vault password field. */
  | { ok: false; kind: "password_needed" }
  | { ok: false; kind: "wrong_password" }
  | { ok: false; kind: "error"; message: string };

export type ValuesPageOpts = {
  projectName: string;
  context: string;
  names: string[];
  /** Show the Vault password field from the start. */
  askPassword: boolean;
  ttlMs: number;
  maxAttempts: number;
  submit: (values: Record<string, string>, password: string) => Promise<SubmitOutcome>;
  now?: () => number;
};

export type ValuesPage = {
  url: string;
  expiresAt: number;
  /** Resolves when the page is closed: submitted, expired, burned or closed. */
  closed: Promise<void>;
  close: () => void;
};

/** Each value can be up to about 145 KB of text. Room for many, without letting a page fill memory. */
const MAX_BODY_BYTES = 8 * 1024 * 1024;

const HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  // Not no-referrer: with it, browsers send "Origin: null" on the form post, and the Origin check would refuse it.
  "Referrer-Policy": "same-origin",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
};

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

const STYLE = `
:root{color-scheme:dark}
body{margin:0;background:#1a1917;color:#efede8;font:16px/1.55 ui-sans-serif,system-ui,sans-serif}
main{max-width:560px;margin:56px auto;padding:0 24px}
h1{font-size:24px;font-weight:600;margin:0 0 8px}
p{color:#a9a59c;margin:0 0 16px}
code{font:14px ui-monospace,monospace;color:#efede8}
form{border-top:1px solid #34322e;margin-top:24px;padding-top:8px}
label{display:block;margin:16px 0 6px;font:14px ui-monospace,monospace}
input{box-sizing:border-box;width:100%;padding:10px 12px;border:1px solid #45423c;border-radius:8px;background:#22211e;color:#efede8;font:14px ui-monospace,monospace}
input:focus{outline:2px solid #6fd68c;outline-offset:1px}
.pw{margin-top:24px;padding-top:8px;border-top:1px solid #34322e}
.hint{font-size:14px;margin:6px 0 0}
.err{color:#f0a6a0}
.ok{color:#6fd68c}
button{margin-top:24px;padding:10px 16px;border:0;border-radius:8px;background:#6fd68c;color:#10110f;font-weight:600;font-size:15px;cursor:pointer}
`;

function page(title: string, body: string): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escapeHtml(title)}</title><style>${STYLE}</style></head><body><main>${body}</main></body></html>`;
}

type FormState = { askPassword: boolean; error?: string; attemptsLeft?: number };

function formPage(opts: ValuesPageOpts, action: string, state: FormState, expiresAt: number): string {
  const until = new Date(expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const fields = opts.names
    .map(
      (n, i) =>
        `<label for="v${i}">${escapeHtml(n)}</label><input id="v${i}" name="v:${escapeHtml(n)}" type="password" autocomplete="off" spellcheck="false"${i === 0 ? " autofocus" : ""}>`
    )
    .join("");
  const password = state.askPassword
    ? `<div class="pw"><label for="vp">Vault password</label><input id="vp" name="vault_password" type="password" autocomplete="current-password"><p class="hint">This machine is not unlocked, so getmyenv needs it to encrypt. It stays on this machine.</p></div>`
    : "";
  const error = state.error
    ? `<p class="err">${escapeHtml(state.error)}${state.attemptsLeft !== undefined ? ` ${state.attemptsLeft} ${state.attemptsLeft === 1 ? "try" : "tries"} left.` : ""}</p>`
    : "";
  return page(
    "getmyenv: values for your agent",
    `<h1>Values for ${escapeHtml(opts.projectName)}</h1>
<p>Your AI agent asked for ${opts.names.length === 1 ? "this value" : "these values"} in <code>${escapeHtml(opts.context)}</code>. Each one is encrypted on this machine before upload. The agent never sees them.</p>
<p class="hint">Leave a field empty to skip it. This page works until ${escapeHtml(until)}, once.</p>
${error}<form method="post" action="${escapeHtml(action)}" autocomplete="off">${fields}${password}<button type="submit">Encrypt and save</button></form>`
  );
}

function messagePage(title: string, text: string, kind: "ok" | "err"): string {
  return page(`getmyenv: ${title}`, `<h1 class="${kind}">${escapeHtml(title)}</h1><p>${escapeHtml(text)}</p>`);
}

const COOKIE = "gme_vp";

function cookieValue(req: http.IncomingMessage): string {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === COOKIE) return v.join("=");
  }
  return "";
}

function sameToken(given: string, token: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

function readBody(req: http.IncomingMessage): Promise<string | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        resolve(null);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", () => resolve(null));
  });
}

/** Start the page. Binds 127.0.0.1 on a free port. The server never keeps the process alive. */
export function startValuesPage(opts: ValuesPageOpts): Promise<ValuesPage> {
  const now = opts.now ?? Date.now;
  const token = randomBytes(32).toString("base64url");
  const expiresAt = now() + opts.ttlMs;
  let state: "open" | "busy" | "closed" = "open";
  let askPassword = opts.askPassword;
  let wrongAttempts = 0;
  let port = 0;
  /** Set by the first browser that opens the page. */
  let claim: string | null = null;
  let resolveClosed!: () => void;
  const closed = new Promise<void>((r) => (resolveClosed = r));

  const server = http.createServer((req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500, HEADERS);
      res.end(messagePage("Something went wrong", "Nothing was saved. Ask your agent to call request_values again.", "err"));
    });
  });

  function close(): void {
    if (state === "closed") return;
    state = "closed";
    server.close();
    server.closeAllConnections?.();
    resolveClosed();
  }

  function send(res: http.ServerResponse, status: number, html: string, after?: () => void): void {
    res.writeHead(status, { ...HEADERS, Connection: "close" });
    res.end(html, after);
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const origin = `http://127.0.0.1:${port}`;
    // DNS rebinding: only the exact loopback address and port this page listens on.
    if (req.headers.host !== `127.0.0.1:${port}`) {
      send(res, 421, messagePage("Wrong address", "Open the link exactly as it was given.", "err"));
      return;
    }
    const path = (req.url ?? "").split("?")[0] ?? "";
    const given = path.startsWith("/v/") ? path.slice(3) : "";
    if (!sameToken(given, token)) {
      send(res, 404, messagePage("Not found", "This link is not valid.", "err"));
      return;
    }
    if (state === "closed" || now() >= expiresAt) {
      send(res, 410, messagePage("This page has closed", "Ask your agent to call request_values again.", "err"), close);
      return;
    }
    const action = `/v/${token}`;
    if (req.method === "GET" && claim === null) {
      claim = randomBytes(32).toString("base64url");
      res.setHeader("Set-Cookie", `${COOKIE}=${claim}; Path=${action}; HttpOnly; SameSite=Strict`);
      send(res, 200, formPage(opts, action, { askPassword }, expiresAt));
      return;
    }
    if (claim === null || !sameToken(cookieValue(req), claim)) {
      send(
        res,
        403,
        messagePage(
          "Already open in another browser",
          "This page works only in the browser that opened it first. If that was not you, close it and ask your agent to call request_values again.",
          "err"
        )
      );
      return;
    }
    if (req.method === "GET") {
      send(res, 200, formPage(opts, action, { askPassword }, expiresAt));
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { ...HEADERS, Allow: "GET, POST" });
      res.end();
      return;
    }
    // Another site cannot post here: browsers always send Origin on a cross-origin POST.
    if (req.headers.origin !== origin) {
      send(res, 403, messagePage("Refused", "This form only accepts posts from its own page.", "err"));
      return;
    }
    if (state === "busy") {
      send(res, 409, messagePage("Already saving", "Wait for the first submit to finish.", "err"));
      return;
    }
    const raw = await readBody(req);
    if (raw === null) {
      send(res, 413, messagePage("Too much at once", "Nothing was saved. Split the values over two requests.", "err"));
      return;
    }
    const form = new URLSearchParams(raw);
    const values: Record<string, string> = {};
    for (const name of opts.names) {
      const v = form.get(`v:${name}`);
      if (v) values[name] = v;
    }
    const password = form.get("vault_password") ?? "";
    if (Object.keys(values).length === 0) {
      send(res, 200, formPage(opts, action, { askPassword, error: "Type at least one value." }, expiresAt));
      return;
    }
    state = "busy";
    let outcome: SubmitOutcome;
    try {
      outcome = await opts.submit(values, password);
    } catch {
      outcome = { ok: false, kind: "error", message: "Nothing was saved." };
    }
    if (state === "busy") state = "open";
    if (outcome.ok) {
      const n = outcome.set.length;
      send(
        res,
        200,
        messagePage(
          `${n} ${n === 1 ? "value" : "values"} saved`,
          `Encrypted on this machine and saved in ${opts.context}: ${outcome.set.join(", ")}. You can close this tab and tell your agent you are done.`,
          "ok"
        ),
        close
      );
      return;
    }
    if (outcome.kind === "password_needed") {
      askPassword = true;
      send(res, 200, formPage(opts, action, { askPassword, error: "Enter your Vault password, then the values again." }, expiresAt));
      return;
    }
    if (outcome.kind === "wrong_password") {
      wrongAttempts++;
      const left = opts.maxAttempts - wrongAttempts;
      if (left <= 0) {
        send(res, 403, messagePage("Page closed", "Too many wrong Vault passwords. Nothing was saved. Ask your agent to call request_values again.", "err"), close);
        return;
      }
      askPassword = true;
      send(res, 200, formPage(opts, action, { askPassword, error: "Wrong Vault password.", attemptsLeft: left }, expiresAt));
      return;
    }
    send(res, 200, formPage(opts, action, { askPassword, error: outcome.message }, expiresAt));
  }

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("Could not start the values page."));
        return;
      }
      port = address.port;
      server.unref();
      const timer = setTimeout(close, opts.ttlMs);
      timer.unref();
      void closed.then(() => clearTimeout(timer));
      resolve({ url: `http://127.0.0.1:${port}/v/${token}`, expiresAt, closed, close });
    });
  });
}
