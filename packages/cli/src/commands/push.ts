import path from "node:path";
import { refuseUnderAgentGrant } from "./grant.js";
import { pc } from "../lib/colors.js";
import { pushFingerprint } from "@getmyenv/crypto";
import {
  describePushDestination,
  PUSH_PROVIDER_TARGETS,
  PUSH_PROVIDER_TITLES,
  PUSH_PROVIDERS,
  PUSH_TOKEN_ENV,
  publicSecretWarning,
} from "@getmyenv/shared";
import { ensureTokenAndLink } from "../lib/bootstrap.js";
import { resolveContext } from "../lib/context.js";
import { promptConfirm } from "../lib/fs.js";
import { readContextValues } from "../lib/read-context.js";
import { wranglerLoginToken } from "../lib/wrangler-login.js";
import { createCloudflareAdapter } from "../providers/cloudflare.js";
import { createNetlifyAdapter } from "../providers/netlify.js";
import type { PlannedVar, PushAdapter, PushProviderId, Skipped } from "../providers/types.js";
import { createVercelAdapter } from "../providers/vercel.js";

export type PushOpts = {
  context?: string;
  apiUrl?: string;
  project?: string;
  team?: string;
  site?: string;
  target?: string;
  /** Cloudflare: Wrangler environment. "" is the top level. */
  env?: string;
  /** Cloudflare: Wrangler config file. */
  config?: string;
  prune?: boolean;
  dryRun?: boolean;
  yes?: boolean;
  /** Read the platform token from this getmyenv context instead of the environment. */
  tokenFrom?: string;
};

type PastPush = {
  provider: string;
  externalId: string;
  target: string;
  fingerprint: string;
  pushedAt: string;
  /** Older servers do not send names. */
  names?: string[];
};

const TOKEN_URLS: Record<PushProviderId, string> = {
  vercel: "https://vercel.com/account/tokens",
  netlify: "https://app.netlify.com/user/applications#personal-access-tokens",
  cloudflare: "https://dash.cloudflare.com/profile/api-tokens (Account > Workers Scripts > Edit), or log in with npx wrangler login",
};

/** Flags that belong to one provider only. */
const PROVIDER_FLAGS: Array<{ key: keyof PushOpts; flag: string; provider: PushProviderId }> = [
  { key: "project", flag: "--project", provider: "vercel" },
  { key: "team", flag: "--team", provider: "vercel" },
  { key: "site", flag: "--site", provider: "netlify" },
  { key: "env", flag: "--env", provider: "cloudflare" },
  { key: "config", flag: "--config", provider: "cloudflare" },
];

function variables(n: number): string {
  return `${n} ${n === 1 ? "variable" : "variables"}`;
}

export function createAdapter(
  provider: PushProviderId,
  token: string,
  opts: PushOpts & { contextSlug?: string; viaWrangler?: boolean }
): PushAdapter {
  if (provider === "cloudflare") {
    return createCloudflareAdapter({
      token,
      env: opts.env,
      config: opts.config,
      contextSlug: opts.contextSlug ?? "",
      viaWrangler: opts.viaWrangler,
    });
  }
  const target = opts.target ?? "production";
  if (provider === "vercel") {
    return createVercelAdapter({ token, target, project: opts.project, team: opts.team });
  }
  return createNetlifyAdapter({ token, target, site: opts.site });
}

/** Refuse flags meant for another provider, and unknown targets, before anything is read. */
export function checkProviderFlags(provider: PushProviderId, opts: PushOpts): void {
  for (const f of PROVIDER_FLAGS) {
    if (f.provider !== provider && opts[f.key] !== undefined) {
      const own = PROVIDER_FLAGS.filter((o) => o.provider === provider).map((o) => o.flag);
      throw new Error(
        `${f.flag} is for ${f.provider}.${own.length ? ` For ${provider} use ${own.join(" or ")}.` : ""}`
      );
    }
  }
  if (provider === "cloudflare") {
    if (opts.target !== undefined) {
      throw new Error("--target is for vercel and netlify. For cloudflare use --env <name>, as with wrangler deploy.");
    }
    return;
  }
  const targets = PUSH_PROVIDER_TARGETS[provider];
  const target = opts.target ?? "production";
  if (!targets.includes(target)) {
    throw new Error(`--target for ${provider} is one of: ${targets.join(", ")}.`);
  }
}

/**
 * Names the destination already has that the last getmyenv push from this
 * context did not write. Pushing replaces them, so the plan says so first.
 * With no record at all, every existing name counts.
 */
export function namesSetElsewhere(plan: PlannedVar[], last: PastPush | undefined): string[] {
  // A record from a server that does not send names says nothing either way.
  if (last && !last.names) return [];
  const ours = new Set(last?.names ?? []);
  return plan.filter((p) => p.change === "update" && !ours.has(p.name)).map((p) => p.name);
}

/** Names-only plan. Values never leave this function except to the platform. */
export function buildPlan(
  adapter: PushAdapter,
  values: Record<string, string>,
  remote: string[],
  prune: boolean
): { upserts: PlannedVar[]; prune: string[]; reserved: string[] } {
  const remoteSet = new Set(remote);
  const reserved: string[] = [];
  const upserts: PlannedVar[] = [];
  for (const name of Object.keys(values).sort()) {
    if (adapter.isReserved(name)) {
      reserved.push(name);
      continue;
    }
    upserts.push({
      name,
      value: values[name]!,
      type: adapter.typeFor(name),
      change: remoteSet.has(name) ? "update" : "add",
    });
  }
  const local = new Set(Object.keys(values));
  const toPrune = prune ? remote.filter((n) => !local.has(n) && !adapter.isReserved(n)).sort() : [];
  return { upserts, prune: toPrune, reserved };
}

export function formatPlan(upserts: PlannedVar[], prune: string[]): string[] {
  const width = Math.max(0, ...upserts.map((u) => u.name.length), ...prune.map((n) => n.length));
  return [
    ...upserts.map((u) => {
      const mark = u.change === "add" ? pc.green("+") : pc.yellow("~");
      return `  ${mark} ${u.name.padEnd(width)}  ${pc.dim(u.type)}`;
    }),
    ...prune.map((n) => `  ${pc.red("-")} ${n.padEnd(width)}  ${pc.dim("(prune)")}`),
  ];
}

function printSkipped(title: string, items: Skipped[]): void {
  if (items.length === 0) return;
  console.log(pc.yellow(title));
  for (const s of items) console.log(`  ${s.name} ${pc.dim(`- ${s.reason}`)}`);
}

function isProvider(p: string): p is PushProviderId {
  return (PUSH_PROVIDERS as readonly string[]).includes(p);
}

/**
 * `push vercel|netlify|cloudflare`: decrypt one context on this machine and
 * write it to the platform with the user's own token. The token never
 * reaches getmyenv.
 */
export async function pushCommand(providerArg: string, opts: PushOpts): Promise<void> {
  refuseUnderAgentGrant("push");
  const provider = providerArg.toLowerCase();
  if (!isProvider(provider)) {
    throw new Error(`Unknown provider: ${providerArg}. Use vercel, netlify or cloudflare.`);
  }
  const title = PUSH_PROVIDER_TITLES[provider];
  checkProviderFlags(provider, opts);
  const linked = await ensureTokenAndLink({ apiUrl: opts.apiUrl });
  if (linked.who.isGuest) {
    throw new Error("Push needs an account. Claim this project first: npx getmyenv claim");
  }
  // A Worker's secrets usually serve production. The folder's default context is
  // usually development. So for Cloudflare the context is never implied, unless
  // a server token is bound to exactly one.
  if (provider === "cloudflare" && !opts.context && !(linked.who.token?.kind === "server" && linked.who.token.context)) {
    throw new Error("Name the context to push: npx getmyenv push cloudflare -c <context>");
  }
  // After the link and guest checks: a platform token does not help an unlinked folder or a guest.
  const tokenEnv = PUSH_TOKEN_ENV[provider];
  let token = process.env[tokenEnv]?.trim();
  let viaWrangler = false;
  if (opts.tokenFrom) {
    // The token stays encrypted in getmyenv and is opened here, like any value. No file, no shell env.
    const from = resolveContext(linked.who, linked.meta, opts.tokenFrom);
    const held = await readContextValues(linked, from.slug, "push");
    token = held.values[tokenEnv]?.trim();
    if (!token) {
      throw new Error(`${from.slug} has no value for ${tokenEnv}. Add it: npx getmyenv set ${tokenEnv} -c ${from.slug}`);
    }
    console.log(pc.dim(`Using ${tokenEnv} from ${from.slug}.`));
  }
  if (!token && provider === "cloudflare") {
    // No API token: use the user's own `wrangler login`, from the Worker's folder.
    const from = opts.config ? path.dirname(path.resolve(opts.config)) : process.cwd();
    token = await wranglerLoginToken(from);
    viaWrangler = true;
  }
  if (!token) {
    throw new Error(`Set ${tokenEnv} to your ${title} token. Create one at ${TOKEN_URLS[provider]}`);
  }
  const ctx = resolveContext(linked.who, linked.meta, opts.context);

  const adapter = createAdapter(provider, token, { ...opts, contextSlug: ctx.slug, viaWrangler });
  if (viaWrangler) console.log(pc.dim(`Using your Wrangler login. Set ${tokenEnv} to use a token instead.`));
  const dest = await adapter.destination();
  const where = describePushDestination(dest);

  const read = await readContextValues(linked, ctx.slug, "push");
  if (Object.keys(read.values).length === 0 || !read.key) {
    throw new Error(`${ctx.slug} has no values to push.`);
  }
  const contextKey = read.key;

  const { skip, warnings } = adapter.check(read.values);
  const skipNames = new Set(skip.map((s) => s.name));
  const values = Object.fromEntries(Object.entries(read.values).filter(([n]) => !skipNames.has(n)));

  const remote = await adapter.remoteNames();
  const plan = buildPlan(adapter, values, remote, Boolean(opts.prune));
  const pushed = Object.fromEntries(plan.upserts.map((u) => [u.name, u.value]));
  if (plan.upserts.length === 0) throw new Error(`Nothing to push from ${ctx.slug}.`);

  console.log(`${pc.bold(ctx.slug)} to ${where}`);
  for (const line of formatPlan(plan.upserts, plan.prune)) console.log(line);
  console.log("");
  if (plan.reserved.length > 0) {
    console.log(pc.dim(`Not pushed, ${dest.title} sets or reserves these names: ${plan.reserved.join(", ")}`));
  }
  printSkipped("Not pushed:", skip);
  if (read.missing.length > 0) {
    console.log(pc.dim(`No value in ${ctx.slug}, not pushed: ${read.missing.map((m) => m.name).join(", ")}`));
  }
  for (const w of warnings) console.log(pc.yellow(w));
  for (const u of plan.upserts) {
    const warn = publicSecretWarning(u.name, u.value);
    if (warn) console.log(pc.yellow(warn));
  }
  for (const note of adapter.planNotes(plan.upserts)) console.log(pc.dim(note));

  // What getmyenv last pushed from this context to this destination. It says
  // nothing about the platform: values there cannot be read back.
  const past = await linked.client
    .request<{ pushes?: PastPush[] }>("GET", `/api/cli/push?context=${encodeURIComponent(ctx.slug)}`)
    .catch(() => ({ pushes: [] as PastPush[] }));
  const last = (past?.pushes ?? []).find(
    (p) => p.provider === dest.provider && p.externalId === dest.externalId && p.target === dest.target
  );
  const unchanged = last !== undefined && last.fingerprint === pushFingerprint(contextKey, pushed);
  if (last) {
    console.log(
      unchanged
        ? `No changes in getmyenv since the last push to ${where}.`
        : `Changed in getmyenv since the last push to ${where}.`
    );
  }
  const elsewhere = namesSetElsewhere(plan.upserts, last);
  if (elsewhere.length > 0) {
    console.log(
      pc.yellow(
        `Already in ${dest.title} and not written by a getmyenv push from ${ctx.slug}: ${elsewhere.join(", ")}. Push replaces their values.`
      )
    );
  }

  if (opts.dryRun) {
    console.log(pc.dim("Dry run. Nothing was written."));
    return;
  }

  // Same values, every name still there, nothing to prune: writing again would
  // only make the platform redeploy. Ask instead, and with --yes do nothing.
  const nothingNew = unchanged && plan.upserts.every((u) => u.change === "update") && plan.prune.length === 0;
  if (nothingNew) {
    const again = `Push the same ${variables(plan.upserts.length)} to ${where} again?`;
    if (opts.yes || !process.stdin.isTTY || !(await promptConfirm(again, { defaultYes: false }))) {
      console.log(pc.dim("Nothing was written. To write the same values again, run push without --yes and answer yes."));
      return;
    }
  }

  // The account a Worker lives in comes from the repo's Wrangler config: show it before writing.
  const whereFull = dest.provider === "cloudflare" ? `${where} in Cloudflare account ${dest.ownerSlug}` : where;
  if (!last) {
    console.log(
      pc.yellow(
        `First push from ${ctx.slug} to ${whereFull}. The destination comes from this folder's config: check it is yours.`
      )
    );
  }
  const question = `Push ${variables(plan.upserts.length)} to ${whereFull}?`;
  if (plan.prune.length > 0) {
    console.log(pc.red(`Removes from ${where}: ${plan.prune.join(", ")}`));
  }
  if (!opts.yes && !nothingNew) {
    if (!process.stdin.isTTY) throw new Error(`${question} Re-run with --yes to confirm.`);
    if (!(await promptConfirm(question, { defaultYes: false }))) {
      console.log(pc.dim("Nothing was written."));
      return;
    }
  }

  const result = await adapter.apply(plan.upserts, plan.prune);
  const readable = result.written.filter((w) => w.type === "readable").length;
  const sensitive = result.written.length - readable;

  if (result.written.length > 0) {
    console.log(
      `${pc.green("✓")} Pushed ${variables(result.written.length)} to ${where}. Readable: ${readable}. Sensitive: ${sensitive}.`
    );
    console.log(`That copy lives in ${dest.title}.`);
    console.log("Future changes in getmyenv are not pushed automatically.");
  }
  if (result.pruned.length > 0) console.log(`Removed: ${result.pruned.join(", ")}`);
  for (const note of result.notes) console.log(pc.yellow(note));
  printSkipped("Not pruned:", result.notPruned);
  printSkipped("Not pushed:", result.notWritten);

  if (result.written.length > 0) {
    const written = Object.fromEntries(result.written.map((w) => [w.name, pushed[w.name]!]));
    try {
      await linked.client.request("POST", "/api/cli/push", {
        context: ctx.slug,
        provider: dest.provider,
        target: dest.target,
        externalId: dest.externalId,
        externalName: dest.externalName,
        ownerSlug: dest.ownerSlug,
        names: Object.keys(written).sort(),
        fingerprint: pushFingerprint(contextKey, written),
      });
    } catch (err) {
      console.log(pc.yellow(`The push worked, but getmyenv could not record it: ${(err as Error).message}`));
    }
  }
  // Anything left undone (not pushed, or not pruned) fails the command.
  if (result.notWritten.length > 0 || result.notPruned.length > 0) process.exitCode = 1;
}
