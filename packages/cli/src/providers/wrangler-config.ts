import fs from "node:fs";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { CLOUDFLARE_ACCOUNT_ID_RE, CLOUDFLARE_TOP_LEVEL, WRANGLER_ENV_RE } from "@getmyenv/shared";

/**
 * The few fields of a Wrangler config that push needs. Wrangler stays the
 * source of truth for which Worker an environment deploys to: getmyenv reads
 * the same file Wrangler reads and asks nothing that file already says.
 */

/**
 * The names Wrangler looks for. Each one is searched from cwd up to the root
 * before the next (workers-utils config-helpers.ts, findWranglerConfig).
 */
export const WRANGLER_CONFIG_FILES = ["wrangler.json", "wrangler.jsonc", "wrangler.toml"] as const;

type RawEnv = {
  name?: unknown;
  account_id?: unknown;
  vars?: unknown;
  secrets?: unknown;
};
type RawConfig = RawEnv & { env?: unknown };

export type WranglerConfig = {
  /** Absolute path of the file that was read. */
  file: string;
  raw: RawConfig;
};

/** The Worker one Wrangler environment deploys to. */
export type WorkerTarget = {
  /** CLOUDFLARE_TOP_LEVEL, or the `[env.<name>]` name. */
  env: string;
  /** The Worker (script) name the secrets API addresses. */
  script: string;
  /** account_id from the config, if any. */
  accountId?: string;
  /** Plain-text `vars` names. A secret cannot share a name with one. */
  varNames: string[];
  /** `secrets.required`, or null when the config has no `secrets`. Not inherited by environments. */
  secretsRequired: string[] | null;
};

/** Strip // and /* *\/ comments and trailing commas outside strings, so JSON.parse reads JSONC. */
export function stripJsonc(text: string): string {
  let out = "";
  let i = 0;
  let inString = false;
  while (i < text.length) {
    const ch = text[i]!;
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (ch === "\\" && i + 1 < text.length) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i++;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 2;
      continue;
    }
    out += ch;
    i++;
  }
  // Trailing commas: a comma followed only by whitespace before } or ]. Strings are already safe
  // because this runs on the text with comments removed and string bodies cannot hold a raw newline.
  return removeTrailingCommas(out);
}

function removeTrailingCommas(text: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      out += ch;
      if (ch === "\\") {
        out += text[i + 1] ?? "";
        i++;
      } else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j]!)) j++;
      if (text[j] === "}" || text[j] === "]") continue;
    }
    out += ch;
  }
  return out;
}

function parseConfigText(file: string, text: string): RawConfig {
  const parsed: unknown = file.endsWith(".toml") ? parseToml(text) : JSON.parse(stripJsonc(text));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${path.basename(file)} is not a Wrangler config object.`);
  }
  return parsed as RawConfig;
}

/**
 * Find the Wrangler config the way Wrangler does: an explicit --config file,
 * or each of WRANGLER_CONFIG_FILES in turn, searched from cwd up to the root
 * before the next name is tried. A `.wrangler/deploy/config.json` redirect next to
 * that file (written by the Cloudflare Vite plugin's build) is followed.
 */
export function findWranglerConfig(opts: { config?: string; cwd?: string } = {}): string | null {
  const cwd = opts.cwd ?? process.cwd();
  if (opts.config) {
    const file = path.resolve(cwd, opts.config);
    if (!fs.existsSync(file)) throw new Error(`No Wrangler config at ${opts.config}.`);
    return file;
  }
  for (const name of WRANGLER_CONFIG_FILES) {
    let dir = path.resolve(cwd);
    for (;;) {
      const file = path.join(dir, name);
      if (fs.existsSync(file)) return readDeployRedirect(dir) ?? file;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return null;
}

/** `.wrangler/deploy/config.json`: `{ "configPath": "../../dist/<worker>/wrangler.json" }`, relative to itself. */
function readDeployRedirect(dir: string): string | null {
  const file = path.join(dir, ".wrangler", "deploy", "config.json");
  if (!fs.existsSync(file)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as { configPath?: unknown };
    if (typeof raw.configPath !== "string" || !raw.configPath) return null;
    const target = path.resolve(path.dirname(file), raw.configPath);
    return fs.existsSync(target) ? target : null;
  } catch {
    return null;
  }
}

export function readWranglerConfig(opts: { config?: string; cwd?: string } = {}): WranglerConfig {
  const file = findWranglerConfig(opts);
  if (!file) {
    throw new Error(
      "No Wrangler config found here or above (wrangler.json, wrangler.jsonc or wrangler.toml). Run push in the Worker's folder, or pass --config <file>."
    );
  }
  let raw: RawConfig;
  try {
    // Without a byte order mark: Notepad and PowerShell 5.1 add one.
    raw = parseConfigText(file, fs.readFileSync(file, "utf8").replace(/^﻿/, ""));
  } catch {
    // JSON and TOML parser messages quote the text they stopped at, and `vars` sometimes
    // hold values people did not mean to show. Name the file only.
    throw new Error(`Could not read ${path.basename(file)}. Check that Wrangler accepts it.`);
  }
  return { file, raw };
}

function envTable(raw: RawConfig): Record<string, RawEnv> {
  const env = raw.env;
  if (!env || typeof env !== "object" || Array.isArray(env)) return {};
  return env as Record<string, RawEnv>;
}

/** `[env.<name>]` names in the config. */
export function wranglerEnvNames(config: WranglerConfig): string[] {
  return Object.keys(envTable(config.raw)).sort();
}

function varNamesOf(vars: unknown): string[] {
  if (!vars || typeof vars !== "object" || Array.isArray(vars)) return [];
  return Object.keys(vars);
}

function secretsRequiredOf(secrets: unknown): string[] | null {
  if (!secrets || typeof secrets !== "object" || Array.isArray(secrets)) return null;
  const required = (secrets as { required?: unknown }).required;
  return Array.isArray(required) ? required.filter((n): n is string => typeof n === "string") : [];
}

/**
 * The Worker an environment deploys to, by Wrangler's rules
 * (workers-utils validation-helpers.ts, appendEnvName):
 * - top level: `name`.
 * - `[env.x]` with its own `name`: that name.
 * - `[env.x]` without one: `<name>-x`.
 * `vars` and `secrets` are not inherited by environments, so only the env's own count.
 * Service environments (`legacy_env = false`) were removed in Wrangler 4.111.
 */
export function workerTarget(config: WranglerConfig, env: string): WorkerTarget {
  const raw = config.raw;
  const file = path.basename(config.file);
  const topName = typeof raw.name === "string" ? raw.name.trim() : "";
  const topAccount = typeof raw.account_id === "string" ? raw.account_id.trim() : undefined;
  const check = (accountId: string | undefined) => {
    if (accountId !== undefined && !CLOUDFLARE_ACCOUNT_ID_RE.test(accountId)) {
      throw new Error(`account_id in ${file} is not a Cloudflare account id (32 hex characters).`);
    }
    return accountId;
  };

  if (env === CLOUDFLARE_TOP_LEVEL) {
    if (!topName) throw new Error(`${file} has no name. Wrangler needs one to deploy, and push needs it to find the Worker.`);
    return {
      env,
      script: topName,
      accountId: check(topAccount),
      varNames: varNamesOf(raw.vars),
      secretsRequired: secretsRequiredOf(raw.secrets),
    };
  }
  if (!WRANGLER_ENV_RE.test(env)) throw new Error(`"${env}" is not a Wrangler environment name.`);
  const table = envTable(raw)[env];
  if (!table || typeof table !== "object") {
    const known = wranglerEnvNames(config);
    throw new Error(
      `${file} has no [env.${env}].${known.length ? ` It has: ${known.join(", ")}.` : " It defines no environments."}`
    );
  }
  const own = typeof table.name === "string" ? table.name.trim() : "";
  if (!topName && !own) throw new Error(`${file} has no name. Wrangler needs one to deploy, and push needs it to find the Worker.`);
  const accountId = check(typeof table.account_id === "string" ? table.account_id.trim() : topAccount);
  return {
    env,
    script: own || `${topName}-${env}`,
    accountId,
    varNames: varNamesOf(table.vars),
    secretsRequired: secretsRequiredOf(table.secrets),
  };
}

/**
 * Pick the Wrangler environment for a push, so a context never lands on a
 * Worker by accident:
 * - `--env <name>` wins. `--env=` (empty) is the top level.
 * - Otherwise an `[env.<context slug>]` is used.
 * - Otherwise, with no environments in the config, the top level.
 * - Otherwise refuse, and list the environments.
 */
export function pickWranglerEnv(
  config: WranglerConfig,
  contextSlug: string,
  explicit: string | undefined
): { env: string; why: "flag" | "context" | "only" } {
  if (explicit !== undefined) {
    const e = explicit.trim();
    return { env: e === "" ? CLOUDFLARE_TOP_LEVEL : e, why: "flag" };
  }
  const envs = wranglerEnvNames(config);
  if (envs.includes(contextSlug)) return { env: contextSlug, why: "context" };
  if (envs.length === 0) return { env: CLOUDFLARE_TOP_LEVEL, why: "only" };
  throw new Error(
    `${path.basename(config.file)} has environments (${envs.join(", ")}) and none is named ${contextSlug}. ` +
      `Pick one with --env <name>, or --env= for the top-level Worker.`
  );
}
