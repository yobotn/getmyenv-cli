import { isUnsafeEnvName } from "@getmyenv/shared";
import { pcErr as pc } from "./colors.js";
import { mergeEnv } from "./run-env.js";
import { dotenvLines, spawnChild } from "./spawn-child.js";

export type DeliverOpts = {
  /** false with --no-mask. */
  mask?: boolean;
  /** --stdin: also write NAME=value lines to the command's input. */
  stdin?: boolean;
  allowUnsafeEnv?: boolean;
};

/** Names like PATH or NODE_OPTIONS change how programs start. Refused unless --allow-unsafe-env. */
export function unsafeDeliverError(names: string[], opts: Pick<DeliverOpts, "allowUnsafeEnv">): string | null {
  if (opts.allowUnsafeEnv) return null;
  const unsafe = names.filter(isUnsafeEnvName).sort();
  if (unsafe.length === 0) return null;
  return `${unsafe.join(", ")} would change how programs start, so it was not passed. Use another name with --as, or pass it anyway: --allow-unsafe-env`;
}

/**
 * Hand received values to one command and nothing else: in its environment,
 * and with --stdin as NAME=value lines on its input. Nothing is stored or
 * printed by getmyenv, and piped output hides the values. Returns the exit code.
 */
export async function deliverToCommand(
  values: Record<string, string>,
  childArgs: string[],
  opts: DeliverOpts,
  source: string
): Promise<number> {
  const names = Object.keys(values);
  const unsafe = unsafeDeliverError(names, opts);
  if (unsafe) throw new Error(unsafe);
  const merged = mergeEnv(process.env, values, [], false);
  console.error(
    `${pc.green("✓")} ${names.join(", ")} ${pc.dim(`from ${source}, to ${childArgs[0]}${opts.stdin ? " (environment and input)" : ""}. Not stored.`)}`
  );
  return spawnChild({
    env: merged.env,
    applied: merged.applied,
    childArgs,
    mask: opts.mask,
    stdinText: opts.stdin ? dotenvLines(values) : undefined,
  });
}
