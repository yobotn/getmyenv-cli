import fs from "node:fs";
import path from "node:path";
import { CLOUDFLARE_TOP_LEVEL } from "@getmyenv/shared";
import { findWranglerConfig, readWranglerConfig, workerTarget } from "../providers/wrangler-config.js";

/**
 * `getmyenv run -- wrangler dev`. run puts the context in Wrangler's process
 * environment, and changes nothing else. Wrangler then decides what the local
 * Worker sees (wrangler dev-vars.ts, getVarsForDev):
 * - a `.dev.vars.<env>` or `.dev.vars` file wins, and the process environment is ignored;
 * - otherwise, with `secrets.required` in the config, those names come from the
 *   process environment (and `.env` files), and only those;
 * - otherwise only with CLOUDFLARE_INCLUDE_PROCESS_ENV=true, and then the whole
 *   process environment reaches the Worker.
 * These hints say which case applies. Names only, never values. run never
 * writes a file or sets CLOUDFLARE_INCLUDE_PROCESS_ENV on its own.
 */

const PACKAGE_RUNNERS = new Set(["npm", "pnpm", "yarn", "bun"]);

function base(arg: string): string {
  // win32.basename splits on both / and \, so a Windows path is read right on any OS.
  return path.win32.basename(arg).replace(/\.(cmd|exe|js|mjs|cjs|ps1)$/i, "").toLowerCase();
}

/** `--env x`, `--env=x` or `-e x` in a Wrangler command line. */
function envFlag(words: string[]): string | undefined {
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    if (w.startsWith("--env=")) return w.slice("--env=".length);
    if ((w === "--env" || w === "-e") && words[i + 1] !== undefined) return words[i + 1];
  }
  return undefined;
}

function splitScript(script: string): string[] {
  return script.split(/\s+/).filter(Boolean);
}

type DevCommand = { env: string | undefined; envFile: boolean };

/** `wrangler dev ...` among some words: the flags after it. */
function wranglerDev(words: string[]): DevCommand | null {
  const w = words.findIndex((a) => base(a) === "wrangler");
  if (w < 0) return null;
  const rest = words.slice(w + 1);
  const dev = rest.findIndex((a) => a === "dev");
  // `wrangler dev` or `wrangler pages dev` style: the first non-flag word must be dev.
  const firstWord = rest.find((a) => !a.startsWith("-"));
  if (dev < 0 || firstWord !== "dev") return null;
  const flags = rest.slice(dev + 1);
  return { env: envFlag(flags), envFile: flags.some((f) => f === "--env-file" || f.startsWith("--env-file=")) };
}

function packageScript(args: string[], cwd: string): string | null {
  const runner = base(args[0] ?? "");
  if (!PACKAGE_RUNNERS.has(runner)) return null;
  const [, a1, a2] = args;
  let name: string | undefined;
  if (a1 === "run" || a1 === "run-script") name = a2;
  else if (runner === "npm") name = a1 === "start" ? "start" : undefined;
  else if (runner !== "bun") name = a1;
  if (!name) return null;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(cwd, "package.json"), "utf8")) as {
      scripts?: Record<string, unknown>;
      dependencies?: Record<string, unknown>;
      devDependencies?: Record<string, unknown>;
    };
    const script = pkg.scripts?.[name];
    if (typeof script !== "string") return null;
    const usesVitePlugin = Boolean(pkg.dependencies?.["@cloudflare/vite-plugin"] ?? pkg.devDependencies?.["@cloudflare/vite-plugin"]);
    if (usesVitePlugin && /(^|[\s;&|])(vite|react-router|astro)(\s+dev)?(\s|$)/.test(script)) return "vite";
    return script;
  } catch {
    return null;
  }
}

/** The Worker dev command run is about to start, if any: wrangler dev directly, or through a package script. */
export function detectWorkerDev(args: string[], cwd: string, env: NodeJS.ProcessEnv): DevCommand | null {
  const direct = wranglerDev(args);
  if (direct) return { ...direct, env: direct.env ?? env.CLOUDFLARE_ENV };
  const script = packageScript(args, cwd);
  if (script === "vite") return { env: env.CLOUDFLARE_ENV, envFile: false };
  if (script) {
    const viaScript = wranglerDev(splitScript(script));
    if (viaScript) return { ...viaScript, env: viaScript.env ?? env.CLOUDFLARE_ENV };
  }
  return null;
}

function listNames(names: string[], max = 6): string {
  return names.length <= max ? names.join(", ") : `${names.slice(0, max).join(", ")}, +${names.length - max}`;
}

/** Hint lines for a Worker dev command, or none when it is not one or has no Wrangler config. */
export function workerDevHints(opts: {
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Names run passes from the context. */
  names: string[];
}): string[] {
  const dev = detectWorkerDev(opts.args, opts.cwd, opts.env);
  if (!dev) return [];
  let file: string | null;
  try {
    file = findWranglerConfig({ cwd: opts.cwd });
  } catch {
    return [];
  }
  if (!file) return [];
  const dir = path.dirname(file);
  const envName = dev.env?.trim() || undefined;

  if (!dev.envFile) {
    const devVars = [envName ? `.dev.vars.${envName}` : null, ".dev.vars"].find(
      (f): f is string => f !== null && fs.existsSync(path.join(dir, f))
    );
    if (devVars) {
      return [
        `Wrangler reads ${devVars} and then ignores the variables run passes. Import it once and delete it, so the values live only in getmyenv:`,
        `  npx getmyenv import ${devVars}${envName ? ` -c ${envName}` : ""}`,
      ];
    }
  }

  let required: string[] | null = null;
  try {
    const config = readWranglerConfig({ cwd: opts.cwd });
    required = workerTarget(config, envName ?? CLOUDFLARE_TOP_LEVEL).secretsRequired;
  } catch {
    // An unknown env or a config Wrangler will complain about itself.
    return [];
  }

  if (required) {
    const declared = new Set(required);
    const notDeclared = opts.names.filter((n) => !declared.has(n));
    if (notDeclared.length === 0) return [];
    return [
      `The Worker gets only the names in secrets.required. Not in it, so not passed to the Worker: ${listNames(notDeclared)}.`,
    ];
  }

  if (/^(true|1)$/i.test(opts.env.CLOUDFLARE_INCLUDE_PROCESS_ENV ?? "")) {
    return ["CLOUDFLARE_INCLUDE_PROCESS_ENV is on: the Worker gets every variable of this shell, not only the context's."];
  }

  const names = opts.names.length > 0 ? opts.names : ["API_KEY"];
  const where = envName ? ` under [env.${envName}]` : "";
  return [
    `Wrangler does not pass these variables to the Worker yet. Declare them in ${path.basename(file)}${where} (Wrangler 4.88 or later):`,
    `  ${secretsDeclaration(file, names)}`,
    "Or set CLOUDFLARE_INCLUDE_PROCESS_ENV=true, which passes your whole shell environment.",
  ];
}

/** The `secrets` block to paste, in the config's own format. */
export function secretsDeclaration(file: string, names: string[]): string {
  const list = names.map((n) => JSON.stringify(n)).join(", ");
  return file.endsWith(".toml") ? `secrets = { required = [${list}] }` : `"secrets": { "required": [${list}] }`;
}
