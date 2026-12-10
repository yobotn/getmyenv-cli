import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Where the CLI finds the programs it starts itself (git, icacls, taskkill,
 * rundll32, powershell, cmd).
 *
 * On Windows, starting a program by bare name searches the current folder, and
 * the `cwd` given to spawn, before PATH. A cloned repository can ship its own
 * `git.exe` or `icacls.exe` at its root, and it would run as soon as the CLI is
 * used there. So Windows tools are started by their full path under the
 * Windows folder, and git is looked up on PATH only, skipping any PATH entry
 * that is relative or inside the folders the CLI works in.
 *
 * The user's own command in `run` is not started here: it keeps the normal
 * rules of their shell.
 */

type Env = Record<string, string | undefined>;

/** Case-insensitive lookup, as Windows reads environment names. */
function envValue(env: Env, name: string): string | undefined {
  if (env[name] !== undefined) return env[name];
  const key = Object.keys(env).find((k) => k.toUpperCase() === name.toUpperCase());
  return key ? env[key] : undefined;
}

/** The Windows folder, for example C:\Windows. Only an absolute path is used. */
export function windowsRoot(env: Env = process.env): string {
  for (const name of ["SystemRoot", "windir"]) {
    const v = envValue(env, name)?.trim();
    if (v && path.win32.isAbsolute(v) && !v.startsWith("\\\\")) return v;
  }
  return "C:\\Windows";
}

export type SystemTool = "icacls" | "taskkill" | "rundll32" | "powershell" | "cmd" | "whoami";

/**
 * The full path of a Windows tool, under %SystemRoot%\System32. On other
 * systems the bare name: there spawn searches PATH only, never the folder.
 */
export function systemTool(
  name: SystemTool,
  platform: NodeJS.Platform = process.platform,
  env: Env = process.env
): string {
  if (platform !== "win32") return name;
  const system32 = path.win32.join(windowsRoot(env), "System32");
  if (name === "powershell") return path.win32.join(system32, "WindowsPowerShell", "v1.0", "powershell.exe");
  return path.win32.join(system32, `${name}.exe`);
}

function samePath(a: string, b: string, platform: NodeJS.Platform): boolean {
  return platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** True when `dir` is `parent` or inside it. */
function isInside(dir: string, parent: string, platform: NodeJS.Platform): boolean {
  const p = platform === "win32" ? path.win32 : path.posix;
  const rel = p.relative(parent, dir);
  if (samePath(dir, parent, platform)) return true;
  return rel !== "" && !rel.startsWith("..") && !p.isAbsolute(rel);
}

function realOrResolved(dir: string, platform: NodeJS.Platform): string {
  const p = platform === "win32" ? path.win32 : path.posix;
  try {
    return fs.realpathSync.native(dir);
  } catch {
    return p.resolve(dir);
  }
}

export type FindOnPathOptions = {
  /** Folders a PATH entry must not be in: the spawn cwd and the current folder are always added. */
  exclude?: string[];
  cwd?: string;
  env?: Env;
  platform?: NodeJS.Platform;
};

/**
 * Find a program on PATH without ever using the current folder, the folder
 * given to spawn, or a relative PATH entry. On Windows only `.exe` and `.com`
 * are taken: spawn cannot start a `.cmd` or `.bat` without a shell. Null when
 * it is not found.
 */
export function findOnPath(name: string, opts: FindOnPathOptions = {}): string | null {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const p = platform === "win32" ? path.win32 : path.posix;
  const excluded = [process.cwd(), ...(opts.cwd ? [opts.cwd] : []), ...(opts.exclude ?? [])].flatMap((d) => {
    const resolved = p.resolve(d);
    const real = realOrResolved(d, platform);
    return resolved === real ? [resolved] : [resolved, real];
  });
  const home = realOrResolved(os.homedir(), platform);
  // A folder blocks the PATH entries inside it, like a project's node_modules/.bin.
  // The home folder or one above it blocks only itself: tools installed under
  // the profile (Scoop, ~/.local/bin) must stay usable when the CLI runs from home.
  const blocks = (ex: string, dir: string) =>
    isInside(home, ex, platform) ? samePath(dir, ex, platform) : isInside(dir, ex, platform);
  const entries = (envValue(env, "PATH") ?? "").split(platform === "win32" ? ";" : ":");
  const exts =
    platform === "win32"
      ? (envValue(env, "PATHEXT") ?? ".COM;.EXE")
          .split(";")
          .map((e) => e.trim().toLowerCase())
          .filter((e) => e === ".exe" || e === ".com")
      : [""];
  const hasExt = platform === "win32" && /\.(exe|com)$/i.test(name);
  for (const raw of entries) {
    const entry = raw.trim().replace(/^"(.*)"$/, "$1");
    if (!entry || !p.isAbsolute(entry)) continue;
    if (platform === "win32" && entry.startsWith("\\\\")) continue;
    const dir = p.resolve(entry);
    const real = realOrResolved(dir, platform);
    if (excluded.some((ex) => blocks(ex, dir) || blocks(ex, real))) continue;
    for (const ext of hasExt ? [""] : exts) {
      const file = p.join(dir, name + ext);
      try {
        const st = fs.statSync(file);
        if (!st.isFile()) continue;
        if (platform !== "win32" && (st.mode & 0o111) === 0) continue;
        return file;
      } catch {
        /* not here */
      }
    }
  }
  return null;
}

const gitCache = new Map<string, string | null>();

/**
 * The git program, found on PATH as `findOnPath` does, never in `cwd` (the
 * folder git will run in) or the current folder. Null without git.
 */
export function gitCommand(cwd: string, env: Env = process.env, platform: NodeJS.Platform = process.platform): string | null {
  const key = [platform, cwd, process.cwd(), envValue(env, "PATH") ?? "", envValue(env, "PATHEXT") ?? ""].join("\0");
  if (gitCache.has(key)) return gitCache.get(key)!;
  const found = findOnPath("git", { cwd, env, platform });
  gitCache.set(key, found);
  return found;
}
