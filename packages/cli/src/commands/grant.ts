import {
  base64UrlToBytes,
  bytesToBase64Url,
  decryptSecret,
  encryptSecret,
  getRandomBytes,
  parsePayload,
  serializePayload,
  wipe,
} from "@getmyenv/crypto";
import {
  AGENT_GRANT_DEFAULT_DURATION,
  AGENT_GRANT_DURATION_CHOICES,
  AGENT_GRANT_DURATION_LIST,
  AGENT_GRANT_ID_RE,
  AGENT_GRANT_MAX_NAMES,
  type AgentGrantDuration,
  ownEnvNameError,
  variableNameSchema,
} from "@getmyenv/shared";
import { ApiError, type ContextInfo } from "../lib/api.js";
import { ensureTokenAndLink, type Linked } from "../lib/bootstrap.js";
import { pc } from "../lib/colors.js";
import { resolveContext } from "../lib/context.js";
import {
  activeGrantEntries,
  readGrantEntries,
  removeGrantEntries,
  saveGrantEntry,
  type GrantEntry,
} from "../lib/grant-file.js";
import { decryptContext, type ContextData, type DecryptedContext } from "../lib/read-context.js";
import type { MissingKey } from "../lib/run-env.js";
import { lockThisMachine } from "./lock.js";
import { invalidNameMessage, looksLikeSecret, SECRET_NAME_MESSAGE } from "./set.js";

export type GrantOpts = { context?: string; apiUrl?: string; for?: string };

/** Without a terminal there is no human. An agent must not grant itself. */
export const GRANT_NO_TTY =
  "grant needs a terminal, so an AI agent cannot grant itself. Ask the human to run it in a terminal: npx getmyenv grant NAME... -c <context> --for 30m";

const KEY_BYTES = 32;

/** The answer when the server no longer hands out a grant. */
export const GRANT_ENDED =
  "The agent grant in this folder has ended or expired. Ask the human to run npx getmyenv grant again in a terminal.";

/** `--for 15m|30m|1h|8h` in milliseconds. */
export function parseGrantDuration(raw: string | undefined): number {
  const choice = (raw ?? AGENT_GRANT_DEFAULT_DURATION).trim() as AgentGrantDuration;
  if (!Object.hasOwn(AGENT_GRANT_DURATION_CHOICES, choice)) {
    throw new Error(`--for takes ${AGENT_GRANT_DURATION_LIST}.`);
  }
  return AGENT_GRANT_DURATION_CHOICES[choice];
}

/** Valid, distinct names, in the order given. Throws on the first bad one. */
export function parseGrantNames(raw: string[]): string[] {
  const names: string[] = [];
  for (const r of raw) {
    const name = r.trim();
    if (name.includes("=")) throw new Error("grant takes names, never values. The values come from the context.");
    if (!variableNameSchema.safeParse(name).success) throw new Error(invalidNameMessage(name));
    if (looksLikeSecret(name)) throw new Error(SECRET_NAME_MESSAGE);
    if (!names.includes(name)) names.push(name);
  }
  if (names.length === 0) throw new Error("Name the variables to grant: npx getmyenv grant STRIPE_SECRET_KEY DATABASE_URL");
  if (names.length > AGENT_GRANT_MAX_NAMES) throw new Error(`One grant holds up to ${AGENT_GRANT_MAX_NAMES} names.`);
  const own = ownEnvNameError(names);
  if (own) throw new Error(own);
  return names;
}

function formatTime(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/** Server tokens and guest projects cannot use grants. */
export function refuseGrantHolder(linked: Pick<Linked, "who">): void {
  if (linked.who.token.kind === "server") {
    throw new Error("Server tokens cannot use agent grants. Run grant in your project folder.");
  }
  if (linked.who.isGuest) {
    throw new Error(
      "Guest projects cannot use agent grants. The guest key is in .getmyenv/claim.json, which an agent in this folder can read, so a grant would limit nothing. Claim the project first: npx getmyenv claim"
    );
  }
}

/**
 * Encrypt the chosen values with a new random grant key, store the
 * ciphertext on the server and the key in .getmyenv/grant.json. Only names,
 * ciphertext and the expiry go to the server. Never the key.
 */
export async function createAgentGrantFromValues(input: {
  linked: Pick<Linked, "apiUrl" | "client" | "who">;
  context: string;
  values: Record<string, string>;
  durationMs: number;
  now?: number;
}): Promise<{ id: string; names: string[]; expiresAt: string }> {
  const key = getRandomBytes(KEY_BYTES);
  try {
    const sealed: Record<string, string> = {};
    for (const [name, value] of Object.entries(input.values)) {
      sealed[name] = serializePayload(encryptSecret(key, name, value));
    }
    const expiresAt = new Date((input.now ?? Date.now()) + input.durationMs).toISOString();
    const res = await input.linked.client.request<{ id: string; names: string[]; expiresAt: string }>(
      "POST",
      "/api/cli/agent-grants",
      { context: input.context, values: sealed, expiresAt }
    );
    if (!AGENT_GRANT_ID_RE.test(res.id)) throw new Error("The server sent an invalid grant id. No grant was made.");
    try {
      saveGrantEntry(res.id, {
        key: bytesToBase64Url(key),
        apiOrigin: new URL(input.linked.apiUrl).origin,
        projectId: input.linked.who.project.id,
        context: input.context,
        names: Object.keys(input.values),
        expiresAt: res.expiresAt,
        createdAt: new Date().toISOString(),
      });
    } catch (err) {
      // No key here means nobody can use it. End it on the server too.
      await input.linked.client.request("DELETE", `/api/cli/agent-grants/${res.id}`).catch(() => undefined);
      throw err;
    }
    return { id: res.id, names: Object.keys(input.values), expiresAt: res.expiresAt };
  } finally {
    wipe(key);
  }
}

/** `grant NAME...`: let run without a terminal pass only these names, for a fixed time. */
export async function grantCommand(rawNames: string[], opts: GrantOpts): Promise<void> {
  // Before any request: an agent must not grant itself.
  if (!process.stdin.isTTY) throw new Error(GRANT_NO_TTY);
  const names = parseGrantNames(rawNames ?? []);
  const durationMs = parseGrantDuration(opts.for);

  const linked = await ensureTokenAndLink({ apiUrl: opts.apiUrl });
  refuseGrantHolder(linked);
  const ctx = resolveContext(linked.who, linked.meta, opts.context);
  if (ctx.protection === "locked") {
    throw new Error(
      `${ctx.slug} is Read-only. A folder token cannot read Read-only values, so it cannot grant them. Pick an open context with -c.`
    );
  }
  // Fail on a broken grant.json before the server holds a grant no key can open.
  readGrantEntries();

  const data = await linked.client.request<ContextData>("GET", `/api/cli/values?context=${encodeURIComponent(ctx.slug)}`);
  const chosen = data.values.filter((v) => names.includes(v.name));
  const absent = names.filter((n) => !chosen.some((v) => v.name === n));
  if (absent.length > 0) {
    const known = (n: string) => data.missing.some((m) => m.name === n);
    throw new Error(
      absent
        .map((n) => (known(n) ? `${n} has no value in ${ctx.slug}.` : `${n} is not in ${ctx.slug}.`))
        .join(" ") + " See the names: npx getmyenv ls"
    );
  }

  let values: Record<string, string>;
  try {
    // Read the keys without keeping them, then lock: the agent runs as this OS user.
    values = (await decryptContext(linked, ctx, { ...data, values: chosen }, { remember: false })).values;
  } finally {
    await lockThisMachine(linked.apiUrl);
  }
  const created = await createAgentGrantFromValues({ linked, context: ctx.slug, values, durationMs });
  values = {};
  console.log(
    `${pc.green("✓")} Agent grant for ${created.names.join(", ")} from ${ctx.slug}, until ${formatTime(created.expiresAt)}.`
  );
  console.log(pc.dim("Locked the vault on this machine. A grant limits an agent only while the vault stays locked here."));
  console.log(pc.dim("The agent runs: npx getmyenv run -- <command>. It gets only these names. The server logs each use."));
  console.log(pc.dim("See uses: npx getmyenv grant status. End it now: npx getmyenv grant end"));
}

type GrantRow = {
  id: string;
  context: string;
  names: string[];
  createdAt: string;
  expiresAt: string;
  endedAt: string | null;
  uses: number;
  lastUsedAt: string | null;
  thisFolder: boolean;
};

function uses(n: number): string {
  return `${n} use${n === 1 ? "" : "s"}`;
}

/** Two lines per grant for `grant status`. */
export function grantStatusLines(rows: GrantRow[], now = Date.now()): string[] {
  if (rows.length === 0) return ["No agent grants in this project. Make one: npx getmyenv grant NAME... --for 30m"];
  const out: string[] = [];
  for (const r of rows) {
    const state = r.endedAt
      ? `ended ${formatTime(r.endedAt)}`
      : new Date(r.expiresAt).getTime() <= now
        ? `expired ${formatTime(r.expiresAt)}`
        : `active until ${formatTime(r.expiresAt)}`;
    const last = r.lastUsedAt ? `, last ${formatTime(r.lastUsedAt)}` : "";
    out.push(`${r.id}  ${r.context}  ${state}  ${uses(r.uses)}${last}${r.thisFolder ? "  (this folder)" : ""}`);
    out.push(`  ${r.names.join(", ")}`);
  }
  return out;
}

/** `grant status`: this project's grants. Names and counts only. */
export async function grantStatusCommand(opts: { apiUrl?: string }): Promise<void> {
  const linked = await ensureTokenAndLink({ apiUrl: opts.apiUrl });
  refuseGrantHolder(linked);
  const res = await linked.client.request<{ grants: GrantRow[] }>("GET", "/api/cli/agent-grants");
  for (const line of grantStatusLines(res.grants)) console.log(line);
}

/** End one grant on the server. An ended or unknown grant counts as ended. */
async function endOnServer(linked: Pick<Linked, "client">, id: string): Promise<void> {
  try {
    await linked.client.request("DELETE", `/api/cli/agent-grants/${id}`);
  } catch (err) {
    if (err instanceof ApiError && err.code === "agent_grant_gone") return;
    throw err;
  }
}

/** `grant end [id]`: end grants now and delete their keys here. */
export async function grantEndCommand(id: string | undefined, opts: { apiUrl?: string }): Promise<void> {
  if (id !== undefined && !AGENT_GRANT_ID_RE.test(id.trim())) {
    throw new Error("That is not a grant id. See the ids: npx getmyenv grant status");
  }
  const linked = await ensureTokenAndLink({ apiUrl: opts.apiUrl });
  refuseGrantHolder(linked);
  const origin = new URL(linked.apiUrl).origin;
  const local = Object.entries(readGrantEntries()).filter(
    ([, e]) => e.apiOrigin === origin && e.projectId === linked.who.project.id
  );
  const ids = id !== undefined ? [id.trim()] : local.map(([gid]) => gid);
  if (ids.length === 0) {
    console.log(pc.dim("No agent grants made in this folder. See the project's grants: npx getmyenv grant status"));
    return;
  }
  for (const gid of ids) {
    await endOnServer(linked, gid);
    removeGrantEntries([gid]);
  }
  console.log(`${pc.green("✓")} Ended ${ids.length === 1 ? "the agent grant" : `${ids.length} agent grants`}. run without a terminal no longer gets ${ids.length === 1 ? "its" : "their"} values.`);
}

/**
 * The guard for commands that would put values somewhere an agent can read
 * them later: export, push, handoff, run --no-mask. On only for callers
 * without a terminal, while a grant is active in this folder. It guards
 * against mistakes. It is not a security boundary.
 */
export function refuseUnderAgentGrant(what: string): void {
  if (process.stdin.isTTY) return;
  const active = activeGrantEntries();
  if (active === "invalid") {
    throw new Error(`${what} is off without a terminal: .getmyenv/grant.json is not valid. Fix it or move it.`);
  }
  if (active.length === 0) return;
  const [, first] = active[0]!;
  throw new Error(
    `${what} is off without a terminal while an agent grant is active in this folder (${first.names.join(", ")} from ${first.context}, until ${formatTime(first.expiresAt)}). Run it in a terminal, or end the grant: npx getmyenv grant end`
  );
}

/** Whether run in this process should use a grant: no terminal, and a grant file in this folder. */
export function shouldRunUnderGrant(): boolean {
  if (process.stdin.isTTY) return false;
  try {
    return Object.keys(readGrantEntries()).length > 0;
  } catch {
    return true;
  }
}

export type GrantRunValues = DecryptedContext & {
  context: ContextInfo;
  grant: { id: string; names: string[]; expiresAt: string };
};

/** Pick the grant for this run: by -c, else the only granted context, else the default context. */
function pickGrant(
  linked: Pick<Linked, "apiUrl" | "who" | "meta">,
  entries: Array<[string, GrantEntry]>,
  explicit: string | undefined
): { context: string; candidates: Array<[string, GrantEntry]> } {
  const contexts = [...new Set(entries.map(([, e]) => e.context))];
  let wanted: string;
  if (explicit?.trim()) wanted = resolveContext(linked.who, linked.meta, explicit).slug;
  else if (contexts.length === 1) wanted = contexts[0]!;
  else wanted = resolveContext(linked.who, linked.meta, undefined).slug;
  const candidates = entries.filter(([, e]) => e.context === wanted);
  if (candidates.length === 0) {
    throw new Error(
      `The agent grant in this folder covers ${contexts.join(", ")}, not ${wanted}. Run with -c ${contexts[0]}, or ask the human for a grant for ${wanted}.`
    );
  }
  return { context: wanted, candidates };
}

/**
 * run without a terminal under a grant. Fetches the grant's ciphertext from
 * the server every time, so the server enforces the end and logs the use.
 * Decrypts with the key from grant.json, in memory. Never touches the keychain.
 */
export async function readGrantValues(
  linked: Pick<Linked, "apiUrl" | "client" | "who" | "meta">,
  explicitContext: string | undefined,
  now = Date.now()
): Promise<GrantRunValues> {
  refuseGrantHolder(linked);
  const origin = new URL(linked.apiUrl).origin;
  const all = readGrantEntries();
  const mine = Object.entries(all).filter(([, e]) => e.apiOrigin === origin && e.projectId === linked.who.project.id);
  if (mine.length === 0) {
    throw new Error("The agent grant in this folder is for another project or server. Ask the human to run npx getmyenv grant again.");
  }
  const { candidates } = pickGrant(linked, mine, explicitContext);
  const expired = candidates.filter(([, e]) => new Date(e.expiresAt).getTime() <= now).map(([id]) => id);
  const live = candidates
    .filter(([, e]) => new Date(e.expiresAt).getTime() > now)
    .sort(([, a], [, b]) => b.createdAt.localeCompare(a.createdAt));
  if (expired.length > 0) removeGrantEntries(expired);
  const picked = live[0];
  if (!picked) throw new Error(GRANT_ENDED);
  const [id, entry] = picked;

  let res: { context: ContextInfo; values: Array<{ name: string; ciphertext: string }>; expiresAt: string };
  try {
    res = await linked.client.request("POST", `/api/cli/agent-grants/${id}/use`);
  } catch (err) {
    if (err instanceof ApiError && err.code === "agent_grant_gone") {
      removeGrantEntries([id]);
      throw new Error(GRANT_ENDED);
    }
    throw err;
  }
  const key = base64UrlToBytes(entry.key);
  const values: Record<string, string> = {};
  try {
    for (const v of res.values) {
      // Only the names recorded here, whatever the server sends.
      if (!entry.names.includes(v.name)) continue;
      try {
        values[v.name] = decryptSecret(key, v.name, parsePayload(v.ciphertext));
      } catch {
        throw new Error(`Could not decrypt ${v.name} with the key in .getmyenv/grant.json. Ask the human to run npx getmyenv grant again.`);
      }
    }
  } finally {
    wipe(key);
  }
  const missing: MissingKey[] = [];
  return {
    values,
    missing,
    key: null,
    context: res.context,
    grant: { id, names: entry.names, expiresAt: res.expiresAt },
  };
}
