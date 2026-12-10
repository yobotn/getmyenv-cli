import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { withoutOwnEnv } from "@getmyenv/shared";
import { projectSearchDirs } from "./project-root.js";

/**
 * `push cloudflare` without CLOUDFLARE_API_TOKEN borrows the user's own
 * `wrangler login`. `wrangler auth token --json` prints the current OAuth
 * access token, after refreshing it when it expired (wrangler user.ts,
 * getOAuthTokenFromLocalState). The token stays in this process, goes only to
 * api.cloudflare.com, and is never printed, logged or written.
 *
 * Wrangler is the project's own install, found from the Worker's folder up,
 * and run with this Node. Nothing is downloaded.
 */

const TIMEOUT_MS = 30_000;

export type RunWrangler = (
  entry: string,
  args: string[],
  cwd: string
) => Promise<{ code: number | null; stdout: string; stderr: string }>;

/** The project's `node_modules/wrangler/bin/wrangler.js`, nearest first, never above the project root. */
export function findWranglerEntry(from: string): string | null {
  for (const dir of projectSearchDirs(from)) {
    const entry = path.join(dir, "node_modules", "wrangler", "bin", "wrangler.js");
    if (fs.existsSync(entry)) return entry;
  }
  return null;
}

const runWrangler: RunWrangler = (entry, args, cwd) =>
  new Promise((resolve, reject) => {
    // stdin closed: Wrangler is non-interactive and never opens a browser here.
    const child = spawn(process.execPath, [entry, ...args], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      // Never the CLI's own token or settings.
      env: withoutOwnEnv(process.env) as NodeJS.ProcessEnv,
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString("utf8")));
    const timer = setTimeout(() => child.kill(), TIMEOUT_MS);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });

const LOGIN_HELP = "Log in once with npx wrangler login, or set CLOUDFLARE_API_TOKEN.";

/**
 * The OAuth token of the user's `wrangler login`. Errors name the next step and
 * never quote Wrangler's output, which holds the token on success.
 */
export async function wranglerLoginToken(cwd: string, run: RunWrangler = runWrangler): Promise<string> {
  const entry = findWranglerEntry(cwd);
  if (!entry) {
    throw new Error(
      `Wrangler is not installed in this project. Push uses your Wrangler login when CLOUDFLARE_API_TOKEN is not set. Install it with npm i -D wrangler, or set CLOUDFLARE_API_TOKEN.`
    );
  }
  let res: Awaited<ReturnType<RunWrangler>>;
  try {
    res = await run(entry, ["auth", "token", "--json"], cwd);
  } catch {
    throw new Error(`Could not start Wrangler to read your login. ${LOGIN_HELP}`);
  }
  if (res.code !== 0) {
    // stderr carries Wrangler's own message, never a token.
    if (/not logged in|wrangler login/i.test(res.stderr + res.stdout)) {
      throw new Error(`You are not logged in to Wrangler. ${LOGIN_HELP}`);
    }
    if (/unknown (command|argument)|not a wrangler command/i.test(res.stderr + res.stdout)) {
      throw new Error(
        "This Wrangler cannot share its login (no wrangler auth token). Update it with npm i -D wrangler@latest, or set CLOUDFLARE_API_TOKEN."
      );
    }
    throw new Error(`Wrangler could not read your login. ${LOGIN_HELP}`);
  }
  const start = res.stdout.indexOf("{");
  const end = res.stdout.lastIndexOf("}");
  let parsed: { type?: unknown; token?: unknown } | null = null;
  try {
    parsed = start >= 0 && end > start ? JSON.parse(res.stdout.slice(start, end + 1)) : null;
  } catch {
    parsed = null;
  }
  if (parsed?.type === "api_key") {
    throw new Error(
      "Wrangler is using CLOUDFLARE_API_KEY and CLOUDFLARE_EMAIL. Push does not use a global API key. Set CLOUDFLARE_API_TOKEN instead."
    );
  }
  const token = typeof parsed?.token === "string" ? parsed.token.trim() : "";
  if (!token) throw new Error(`Wrangler did not return a login. ${LOGIN_HELP}`);
  return token;
}
