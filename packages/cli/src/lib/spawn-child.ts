import { spawn, spawnSync } from "node:child_process";
import os from "node:os";
import { finished } from "node:stream/promises";
import { pcErr as pc } from "./colors.js";
import { MaskStream, maskLabel, valuesToMask } from "./mask-output.js";
import { isWindowsBatch, signalExitCode, windowsCommandLine } from "./run-env.js";
import { systemTool } from "./system-command.js";
import { formatDotenvValue } from "@getmyenv/shared";

/** Status lines go to stderr so the child's stdout stays clean for pipes. */
const log = (line = "") => console.error(line);

/** Which of the child's output streams to pipe through the mask: the ones that are not a terminal. */
export function streamsToMask(
  opts: { mask?: boolean },
  tty: { stdout: boolean; stderr: boolean },
  count: number
): { stdout: boolean; stderr: boolean } {
  if (opts.mask === false || count === 0) return { stdout: false, stderr: false };
  return { stdout: !tty.stdout, stderr: !tty.stderr };
}

/**
 * Stop the child when this process is told to stop. On Windows the child runs
 * under cmd.exe, and killing cmd leaves the app running, so end the whole tree.
 * Best effort: errors are ignored.
 */
function stopChild(pid: number | undefined, sig: NodeJS.Signals, kill: () => void): void {
  if (process.platform === "win32" && pid) {
    try {
      spawnSync(systemTool("taskkill"), ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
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

/** One dotenv line per value, quoted as `export` writes them: never code for a shell. */
export function dotenvLines(values: Record<string, string>): string {
  const lines: string[] = [];
  for (const [name, value] of Object.entries(values)) lines.push(`${name}=${formatDotenvValue(value)}`);
  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}

export type SpawnChildInput = {
  /** The whole environment for the child. */
  env: NodeJS.ProcessEnv;
  /** The names getmyenv put in env: their values are hidden in piped output. */
  applied: string[];
  childArgs: string[];
  /** false with --no-mask. */
  mask?: boolean;
  /** Written to the child's stdin, which is then closed. Hidden in its output too. */
  stdinText?: string;
  onSpawn?: () => void;
  /** Where the child's output goes (tests). */
  out?: { stdout: NodeJS.WritableStream & { isTTY?: boolean }; stderr: NodeJS.WritableStream & { isTTY?: boolean } };
};

/**
 * Start a command with values in its environment and wait for it. Output that
 * is not a terminal goes through the mask. Signals reach the child. Returns
 * its exit code, so the caller decides what happens next.
 */
export async function spawnChild(input: SpawnChildInput): Promise<number> {
  const stdout = input.out?.stdout ?? process.stdout;
  const stderr = input.out?.stderr ?? process.stderr;
  const masked = valuesToMask(input.applied, input.env);
  const pipes = streamsToMask(
    { mask: input.mask },
    { stdout: Boolean(stdout.isTTY), stderr: Boolean(stderr.isTTY) },
    masked.length
  );
  if (pipes.stdout || pipes.stderr) {
    log(pc.dim(`Values in the output are hidden, like ${maskLabel(masked[0]!.name)}. Show them with --no-mask.`));
  }
  // Hide the stream when it is not a terminal, or when a test gives its own.
  const pipeOut = pipes.stdout || input.out !== undefined;
  const pipeErr = pipes.stderr || input.out !== undefined;
  const stdio: ["inherit" | "pipe", "inherit" | "pipe", "inherit" | "pipe"] = [
    input.stdinText !== undefined ? "pipe" : "inherit",
    pipeOut ? "pipe" : "inherit",
    pipeErr ? "pipe" : "inherit",
  ];
  const [cmd, ...args] = input.childArgs;
  const child =
    process.platform === "win32"
      ? spawn(windowsCommandLine(input.childArgs, { batch: isWindowsBatch(cmd!, input.env) }), {
          env: input.env,
          stdio,
          // cmd.exe by full path: a bare name is looked up in the current folder first.
          shell: systemTool("cmd"),
        })
      : spawn(cmd!, args, { env: input.env, stdio });
  if (child.stdin && input.stdinText !== undefined) {
    // A child that exits without reading its input must not crash this process.
    child.stdin.on("error", () => undefined);
    child.stdin.end(input.stdinText);
  }
  const hide = input.mask === false ? [] : masked;
  const masks: Array<{ mask: MaskStream; out: NodeJS.WritableStream }> = [];
  if (child.stdout) masks.push({ mask: child.stdout.pipe(new MaskStream(pipes.stdout ? hide : [])), out: stdout });
  if (child.stderr) masks.push({ mask: child.stderr.pipe(new MaskStream(pipes.stderr ? hide : [])), out: stderr });
  for (const m of masks) m.mask.pipe(m.out, { end: false });
  // Ctrl+C already reaches the child through the terminal. Only wait for it.
  const onInt = () => undefined;
  process.on("SIGINT", onInt);
  // SIGTERM / SIGHUP (and SIGBREAK on Windows) are sent to this process only. Pass them on.
  const stops: NodeJS.Signals[] = process.platform === "win32" ? ["SIGTERM", "SIGHUP", "SIGBREAK"] : ["SIGTERM", "SIGHUP"];
  const forward = (sig: NodeJS.Signals) => {
    if (child.exitCode === null && child.signalCode === null) stopChild(child.pid, sig, () => child.kill(sig));
  };
  for (const sig of stops) process.on(sig, forward);
  if (input.onSpawn) child.once("spawn", input.onSpawn);
  const code = await new Promise<number>((resolve) => {
    child.on("error", (err) => {
      log(pc.red(`Could not start ${cmd}: ${err.message}`));
      resolve(127);
    });
    // "close" waits for piped output to finish, so nothing masked is cut off.
    child.on("close", (c, signal) => resolve(c ?? (signal ? signalExitCode(signal, os.constants.signals) : 0)));
  });
  // Let masked output reach the pipe before the caller goes on.
  await Promise.all(masks.map((m) => finished(m.mask).catch(() => undefined)));
  await Promise.all(masks.map((m) => new Promise<void>((resolve) => m.out.write("", () => resolve()))));
  process.off("SIGINT", onInt);
  for (const sig of stops) process.off(sig, forward);
  return code;
}
