import { spawn, spawnSync } from "node:child_process";
import os from "node:os";
import { finished } from "node:stream/promises";
import { pcErr as pc } from "../lib/colors.js";
import { ensureTokenAndLink } from "../lib/bootstrap.js";
import { resolveContext } from "../lib/context.js";
import { pendingFirstRunHints } from "../lib/first-run.js";
import { readContextValues } from "../lib/read-context.js";
import { readGrantValues, refuseUnderAgentGrant, shouldRunUnderGrant } from "./grant.js";
import { workerDevHints } from "../lib/wrangler-dev.js";
import { MaskStream, maskLabel, valuesToMask } from "../lib/mask-output.js";
import { FACTS, unsafeEnvError } from "@getmyenv/shared";
import { ApiError } from "../lib/api.js";
import {
  explainLines,
  mergeEnv,
  runContextLabel,
  signalExitCode,
  validationError,
  isWindowsBatch,
  windowsCommandLine,
} from "../lib/run-env.js";

export type RunOpts = {
  context?: string;
  apiUrl?: string;
  explain?: boolean;
  keepExisting?: boolean;
  allowMissing?: boolean;
  allowUnsafeEnv?: boolean;
  /** false with --no-mask. Masking applies only to output that is not a terminal. */
  mask?: boolean;
};

/** Which of the child's output streams to pipe through the mask: the ones that are not a terminal. */
export function streamsToMask(
  opts: { mask?: boolean },
  tty: { stdout: boolean; stderr: boolean },
  count: number
): { stdout: boolean; stderr: boolean } {
  if (opts.mask === false || count === 0) return { stdout: false, stderr: false };
  return { stdout: !tty.stdout, stderr: !tty.stderr };
}

/** Status lines go to stderr so the child's stdout stays clean for pipes. */
const log = (line = "") => console.error(line);

/** An unreachable or silent server stops run before the app starts. Say why. */
async function withRunNeedsServer<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    if (err instanceof ApiError && err.status === 0) {
      throw new ApiError(`${err.message}\n${FACTS.runNeedsServer}`, 0, err.code);
    }
    throw err;
  }
}

/**
 * Stop the child when this process is told to stop. On Windows the child runs
 * under cmd.exe, and killing cmd leaves the app running, so end the whole tree.
 * Best effort: errors are ignored.
 */
function stopChild(pid: number | undefined, sig: NodeJS.Signals, kill: () => void): void {
  if (process.platform === "win32" && pid) {
    try {
      spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      return;
    } catch {
      /* fall back to kill */
    }
  }
  try {
    kill();
  } catch {
    /* already gone */
  }
}

/** Resolve, validate, merge, spawn. */
export async function runCommand(opts: RunOpts, childArgs: string[]): Promise<void> {
  if (childArgs.length === 0 && !opts.explain) {
    throw new Error("Usage: npx getmyenv run [context] -- <command>");
  }

  // No terminal and a grant in this folder: only the granted names, never the keychain.
  const underGrant = shouldRunUnderGrant();
  if (underGrant && opts.mask === false) refuseUnderAgentGrant("run --no-mask");
  const { linked, res, grant } = await withRunNeedsServer(async () => {
    const linked = await ensureTokenAndLink({ apiUrl: opts.apiUrl });
    if (underGrant) {
      const g = await readGrantValues(linked, opts.context);
      return { linked, res: g, grant: g.grant };
    }
    const ctx = resolveContext(linked.who, linked.meta, opts.context);
    return { linked, res: await readContextValues(linked, ctx.slug, "run"), grant: null };
  });
  const { who } = linked;
  if (grant) {
    log(
      pc.dim(
        `Agent grant: ${grant.names.join(", ")} from ${res.context.slug}, until ${new Date(grant.expiresAt).toLocaleTimeString(undefined, { timeStyle: "short" })}. This use is logged.`
      )
    );
  }

  const merged = mergeEnv(process.env, res.values, res.missing, opts.keepExisting === true);
  const label = runContextLabel(res.context);

  if (opts.explain) {
    log(pc.bold(`${who.project.name} / ${label}`));
    for (const line of explainLines(merged, res.context.slug, { allowUnsafeEnv: opts.allowUnsafeEnv })) log(line);
    log();
  }

  const invalid = validationError(merged, res.context.slug, opts.allowMissing === true);
  if (invalid) throw new Error(invalid);
  const unsafe = opts.allowUnsafeEnv ? null : unsafeEnvError(merged.applied, res.context.slug);
  if (unsafe) throw new Error(unsafe);

  if (childArgs.length === 0) return;

  if (!opts.explain) {
    log(
      `${pc.green("✓")} ${who.project.name} / ${label}: ${merged.applied.length} variable${merged.applied.length === 1 ? "" : "s"}`
    );
  }
  if (merged.ignored.length > 0) {
    log(pc.yellow(`Not passed: ${merged.ignored.join(", ")}. GETMYENV_* names are the CLI's own settings.`));
  }
  if (merged.overridden.length > 0) {
    log(pc.yellow(`Replaced from parent env: ${merged.overridden.join(", ")}`));
  }
  if (merged.kept.length > 0 && !opts.explain) {
    log(pc.dim(`Kept from parent env: ${merged.kept.join(", ")}`));
  }
  if (merged.unresolved.length > 0) {
    log(pc.yellow(`Not set: ${merged.unresolved.map((m) => m.name).join(", ")}`));
  }
  const hints = opts.explain
    ? { lines: [], markShown: () => undefined }
    : pendingFirstRunHints({
        isTTY: Boolean(process.stderr.isTTY),
        env: process.env,
        tokenKind: who.token.kind,
        apiUrl: linked.apiUrl,
        projectId: who.project.id,
        childArgs,
        cwd: process.cwd(),
      });
  for (const line of hints.lines) log(pc.dim(line));
  for (const line of workerDevHints({ args: childArgs, cwd: process.cwd(), env: merged.env, names: merged.applied })) {
    log(pc.yellow(line));
  }

  const masked = valuesToMask(merged.applied, merged.env);
  const pipes = streamsToMask(opts, { stdout: Boolean(process.stdout.isTTY), stderr: Boolean(process.stderr.isTTY) }, masked.length);
  if (pipes.stdout || pipes.stderr) {
    log(pc.dim(`Values in the output are hidden, like ${maskLabel(masked[0]!.name)}. Show them with --no-mask.`));
  }
  const stdio: ["inherit", "inherit" | "pipe", "inherit" | "pipe"] = [
    "inherit",
    pipes.stdout ? "pipe" : "inherit",
    pipes.stderr ? "pipe" : "inherit",
  ];
  const [cmd, ...args] = childArgs;
  const child =
    process.platform === "win32"
      ? spawn(windowsCommandLine(childArgs, { batch: isWindowsBatch(cmd!, merged.env) }), {
          env: merged.env,
          stdio,
          shell: true,
        })
      : spawn(cmd!, args, { env: merged.env, stdio });
  const masks: Array<{ mask: MaskStream; out: NodeJS.WritableStream }> = [];
  if (child.stdout) masks.push({ mask: child.stdout.pipe(new MaskStream(masked)), out: process.stdout });
  if (child.stderr) masks.push({ mask: child.stderr.pipe(new MaskStream(masked)), out: process.stderr });
  for (const m of masks) m.mask.pipe(m.out, { end: false });
  // Ctrl+C already reaches the child through the terminal. Only wait for it.
  process.on("SIGINT", () => undefined);
  // SIGTERM / SIGHUP (and SIGBREAK on Windows) are sent to this process only. Pass them on.
  const stops: NodeJS.Signals[] = process.platform === "win32" ? ["SIGTERM", "SIGHUP", "SIGBREAK"] : ["SIGTERM", "SIGHUP"];
  for (const sig of stops) {
    process.on(sig, () => {
      if (child.exitCode === null && child.signalCode === null) stopChild(child.pid, sig, () => child.kill(sig));
    });
  }
  child.once("spawn", hints.markShown);
  const code = await new Promise<number>((resolve) => {
    child.on("error", (err) => {
      log(pc.red(`Could not start ${cmd}: ${err.message}`));
      resolve(127);
    });
    // "close" waits for piped output to finish, so nothing masked is cut off.
    child.on("close", (c, signal) =>
      resolve(c ?? (signal ? signalExitCode(signal, os.constants.signals) : 0))
    );
  });
  // Let masked output reach the pipe before exiting.
  await Promise.all(masks.map((m) => finished(m.mask).catch(() => undefined)));
  await Promise.all(masks.map((m) => new Promise<void>((resolve) => m.out.write("", () => resolve()))));
  process.exit(code);
}
