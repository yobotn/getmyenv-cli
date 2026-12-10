import { pcErr as pc } from "../lib/colors.js";
import { ensureTokenAndLink } from "../lib/bootstrap.js";
import { resolveContext } from "../lib/context.js";
import { pendingFirstRunHints } from "../lib/first-run.js";
import { readContextValues } from "../lib/read-context.js";
import { readGrantValues, refuseUnderAgentGrant, shouldRunUnderGrant } from "./grant.js";
import { workerDevHints } from "../lib/wrangler-dev.js";
import { spawnChild } from "../lib/spawn-child.js";
import { FACTS, unsafeEnvError } from "@getmyenv/shared";
import { ApiError } from "../lib/api.js";
import { explainLines, mergeEnv, runContextLabel, validationError } from "../lib/run-env.js";

export { streamsToMask } from "../lib/spawn-child.js";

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

  const code = await spawnChild({
    env: merged.env,
    applied: merged.applied,
    childArgs,
    mask: opts.mask,
    onSpawn: hints.markShown,
  });
  process.exit(code);
}
