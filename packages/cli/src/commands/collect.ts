import {
  base64ToBytes,
  base64UrlToBytes,
  bytesToBase64Url,
  decryptSecret,
  generateKeypair,
  openCollectKey,
  parsePayload,
  parseSealedKey,
  wipe,
} from "@getmyenv/crypto";
import {
  COLLECT_ID_RE,
  COLLECT_MAX_NAMES,
  COLLECT_NO_PROJECT_MAX_MS,
  HANDOFF_EXPIRY_CHOICES,
  HANDOFF_NO_PROJECT_MAX_DURATION,
  COLLECT_PULL_DURATION,
  COLLECT_PULL_MS,
  collectNoteSchema,
  parseCollectPullLink,
  FACTS,
  isUnsafeEnvName,
  ownEnvNameError,
  plural,
  unsafeEnvWarning,
  variableNameSchema,
} from "@getmyenv/shared";
import { ApiClient, ApiError, getSessionToken, resolveApiUrl, type ContextInfo } from "../lib/api.js";
import { pc, pcErr } from "../lib/colors.js";
import { ensureTokenAndLink, type Linked } from "../lib/bootstrap.js";
import { readCollectEntries, removeCollectEntries, saveCollectEntry, type CollectEntry } from "../lib/collect-file.js";
import { resolveContext } from "../lib/context.js";
import { readLine } from "../lib/fs.js";
import { syncFromLinked } from "../lib/template-file.js";
import { assertWritable, uploadValues } from "../lib/upload.js";
import { writeKey } from "../lib/vault.js";
import { deliverToCommand } from "../lib/deliver.js";
import { refuseUnderAgentGrant } from "./grant.js";
import { parseHandoffExpiry } from "./handoff.js";
import { invalidNameMessage, looksLikeSecret, SECRET_NAME_MESSAGE } from "./set.js";

export type CollectOpts = { context?: string; apiUrl?: string; expires?: string; note?: string };
export type CollectPullOpts = {
  context?: string;
  apiUrl?: string;
  /** With a command after --: also write NAME=value lines to its input. */
  stdin?: boolean;
  /** false with --no-mask. */
  mask?: boolean;
  allowUnsafeEnv?: boolean;
};

/** Where a link stands. The server decides it with its own clock. */
export type CollectState = "waiting" | "expired" | "sent" | "pulled" | "values_deleted";

/** A collect link as `collect status` and `collect pull` see it. Names and times only. */
export type CollectRow = {
  id: string;
  names: string[];
  context: string;
  createdAt: string;
  expiresAt: string;
  submittedAt: string | null;
  pulledAt: string | null;
  /** Older servers leave these out. */
  state?: CollectState;
  readOnly?: boolean;
};

/** The server's state, or for an older server the same rule worked out here. */
export function collectRowState(r: CollectRow, now = Date.now()): CollectState {
  if (r.state) return r.state;
  if (r.pulledAt) return "pulled";
  if (r.submittedAt) return new Date(r.submittedAt).getTime() + COLLECT_PULL_MS <= now ? "values_deleted" : "sent";
  return new Date(r.expiresAt).getTime() <= now ? "expired" : "waiting";
}

const valuesDeleted = (names: string[]) =>
  `${names.join(", ")}: the values were deleted because they were not pulled within ${COLLECT_PULL_DURATION}. Make a new link.`;

type GoneReason = "values_deleted" | "expired" | "gone";

/** A 404 collect_gone from a pull, with the reason the server gives the link's maker. */
function goneReason(err: unknown): GoneReason | null {
  if (!(err instanceof ApiError) || err.code !== "collect_gone") return null;
  const reason = err.body?.reason;
  return reason === "values_deleted" || reason === "expired" ? reason : "gone";
}

function goneMessage(names: string[], reason: GoneReason): string {
  if (reason === "values_deleted") return valuesDeleted(names);
  if (reason === "expired") return `${names.join(", ")}: the link expired with nothing sent.`;
  return `${names.join(", ")}: the link ended without values to pull. Make a new one if you still need them.`;
}

/** The context is Read-only: say who sets its values, how to pull elsewhere, and the deadline. */
function readOnlyMessage(slug: string): string {
  return `${slug} is now Read-only. ${FACTS.readOnlyWho} Store the values in another context: npx getmyenv collect pull -c <context>. Values not pulled within ${COLLECT_PULL_DURATION} of being sent are deleted.`;
}

/** Check the target context before unlocking anything. */
function assertCanStore(linked: Linked, ctx: ContextInfo): void {
  if (ctx.protection === "locked") throw new Error(readOnlyMessage(ctx.slug));
  assertWritable(linked, ctx);
}

/** Valid, distinct names, in the order given. Throws on the first bad one. */
export function parseCollectNames(raw: string[]): string[] {
  const names: string[] = [];
  for (const r of raw) {
    const name = r.trim();
    if (name.includes("=")) {
      throw new Error("collect takes names, never values. The person types the values in the page.");
    }
    if (!variableNameSchema.safeParse(name).success) throw new Error(invalidNameMessage(name));
    if (looksLikeSecret(name)) throw new Error(SECRET_NAME_MESSAGE);
    if (!names.includes(name)) names.push(name);
  }
  if (names.length === 0) throw new Error("Name the values to ask for: npx getmyenv collect STRIPE_SECRET_KEY");
  if (names.length > COLLECT_MAX_NAMES) {
    throw new Error(`One link asks for up to ${COLLECT_MAX_NAMES} names. Split them over two links.`);
  }
  const own = ownEnvNameError(names);
  if (own) throw new Error(own);
  const unsafe = names.filter(isUnsafeEnvName);
  if (unsafe.length > 0) {
    throw new Error(
      `${unsafe.join(", ")} ${unsafe.length === 1 ? "changes" : "change"} how programs start. A collect link lets someone outside the project write the value, so it cannot ask for ${unsafe.length === 1 ? "it" : "them"}. Set ${unsafe.length === 1 ? "it" : "them"} yourself: npx getmyenv set ${unsafe.join(" ")}`
    );
  }
  return names;
}

/** `<site>/c/<id>#<public key>`. The public key is in the fragment, which browsers never send. */
export function collectLink(apiUrl: string, id: string, publicKey: string): string {
  return `${apiUrl.replace(/\/$/, "")}/c/${id}#${bytesToBase64Url(base64ToBytes(publicKey))}`;
}

function formatTime(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/** "API_KEY, DB_URL sent Dec 10, 2026, 9:30 AM": what arrived and when. */
function arrivedLine(names: string[], submittedAt: string | null | undefined): string {
  return `${names.join(", ") || "nothing"} ${submittedAt ? `sent ${formatTime(submittedAt)}` : "sent"}`;
}

/**
 * Before storing values someone sent through an ask link: say which names
 * arrived and when. Whoever holds the full ask link can send first, so in a
 * terminal the person confirms. Without a terminal (a script), it says what
 * it stores and stores it.
 */
async function confirmCollected(names: string[], submittedAt: string | null | undefined, where: string): Promise<boolean> {
  console.log(`${arrivedLine(names, submittedAt)} through an ask link.`);
  if (!process.stdin.isTTY || !process.stdout.isTTY) return true;
  const answer = (await readLine(`Did you expect these? Store them in ${where}? [y/N] `)).trim().toLowerCase();
  if (answer === "y" || answer === "yes") return true;
  console.log(pc.dim(`Not stored. They wait up to ${COLLECT_PULL_DURATION}: run collect pull again to store them.`));
  return false;
}

function refuseServerToken(linked: Linked): void {
  if (linked.who.token.kind === "server") {
    throw new Error("Server tokens cannot use collect links. Run collect in your project folder.");
  }
}

/** `collect NAME...`: a one-time link that asks someone for values. */
export async function collectCommand(rawNames: string[], opts: CollectOpts): Promise<void> {
  const names = parseCollectNames(rawNames ?? []);
  let note: string | undefined;
  if (opts.note !== undefined) {
    const parsed = collectNoteSchema.safeParse(opts.note);
    if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? "Invalid note.");
    note = parsed.data;
  }
  const expiresInMs = parseHandoffExpiry(opts.expires);

  // No project here: ask anyway. Where the values go is decided when they arrive.
  if (!getSessionToken()) {
    await collectWithoutProject(names, note, expiresInMs, opts);
    return;
  }

  const linked = await ensureTokenAndLink({ apiUrl: opts.apiUrl });
  refuseServerToken(linked);
  const ctx = resolveContext(linked.who, linked.meta, opts.context);
  assertWritable(linked, ctx);
  // Fail on a broken collect.json before the server holds a link no key can open.
  readCollectEntries();

  const { publicKey, privateKey } = generateKeypair();
  try {
    const expiresAt = new Date(Date.now() + expiresInMs).toISOString();
    const res = await linked.client.request<{ id: string; expiresAt: string }>("POST", "/api/cli/collect", {
      context: ctx.slug,
      names,
      ...(note ? { note } : {}),
      expiresAt,
    });
    if (!COLLECT_ID_RE.test(res.id)) throw new Error("The server sent an invalid collect id. No link was made.");
    saveCollectEntry(res.id, {
      privateKey: bytesToBase64Url(privateKey),
      apiOrigin: new URL(linked.apiUrl).origin,
      projectId: linked.who.project.id,
      context: ctx.slug,
      names,
      expiresAt: res.expiresAt,
      createdAt: new Date().toISOString(),
    });
    console.log(collectLink(linked.apiUrl, res.id, publicKey));
    console.error("");
    console.error(
      `${pcErr.green("✓")} One-time link asking for ${names.join(", ")}, for ${ctx.slug}. It takes values once, until ${formatTime(res.expiresAt)}.`
    );
    console.error(pcErr.dim("Send it to the person who has the values. They need no account."));
    console.error(pcErr.dim("When they have sent them, store them from this folder: npx getmyenv collect pull"));
  } finally {
    wipe(privateKey);
  }
}

/** `--expires` choices a link without a project may use: "1h or 24h". */
function noProjectExpiryList(): string {
  const keys = Object.entries(HANDOFF_EXPIRY_CHOICES)
    .filter(([, ms]) => ms <= COLLECT_NO_PROJECT_MAX_MS)
    .map(([k]) => k);
  return keys.length > 1 ? `${keys.slice(0, -1).join(", ")} or ${keys.at(-1)}` : keys.join("");
}

/**
 * `collect NAME...` in a folder without a getmyenv project. Same encryption:
 * the private key stays in .getmyenv/collect.json. The server limits these
 * links by IP and hands back a pull secret, so only this folder can pull.
 */
async function collectWithoutProject(
  names: string[],
  note: string | undefined,
  expiresInMs: number,
  opts: CollectOpts
): Promise<void> {
  if (opts.context) {
    throw new Error(
      "This folder has no getmyenv project, so there is no context yet. Drop -c. When the values arrive, collect pull asks where to keep them."
    );
  }
  if (expiresInMs > COLLECT_NO_PROJECT_MAX_MS) {
    throw new Error(
      `Without a project, a link works for at most ${HANDOFF_NO_PROJECT_MAX_DURATION}. Use --expires ${noProjectExpiryList()}, or run collect in a getmyenv project folder.`
    );
  }
  readCollectEntries();
  const apiUrl = resolveApiUrl(opts.apiUrl);
  const client = new ApiClient(apiUrl);
  const { publicKey, privateKey } = generateKeypair();
  try {
    const expiresAt = new Date(Date.now() + expiresInMs).toISOString();
    const res = await client.request<{ id: string; expiresAt: string; pullSecret: string }>("POST", "/api/collect", {
      names,
      ...(note ? { note } : {}),
      expiresAt,
    });
    if (!COLLECT_ID_RE.test(res.id) || !/^[A-Za-z0-9_-]{43}$/.test(res.pullSecret ?? "")) {
      throw new Error("The server sent an invalid answer. No link was made.");
    }
    saveCollectEntry(res.id, {
      privateKey: bytesToBase64Url(privateKey),
      apiOrigin: new URL(apiUrl).origin,
      projectId: "",
      context: "",
      pullSecret: res.pullSecret,
      names,
      expiresAt: res.expiresAt,
      createdAt: new Date().toISOString(),
    });
    console.log(collectLink(apiUrl, res.id, publicKey));
    console.error("");
    console.error(
      `${pcErr.green("✓")} One-time link asking for ${names.join(", ")}. It takes values once, until ${formatTime(res.expiresAt)}.`
    );
    console.error(pcErr.dim("Send it to the person who has the values. They need no account, and neither do you."));
    console.error(pcErr.dim("When they have sent them, run this in this folder: npx getmyenv collect pull"));
  } finally {
    wipe(privateKey);
  }
}

/** One line per link for `collect status`. */
export function collectStatusLines(rows: CollectRow[], localIds: Set<string>, now = Date.now()): string[] {
  if (rows.length === 0) return ["No collect links in this project. Make one: npx getmyenv collect NAME"];
  return rows.map((r) => {
    const sent = r.submittedAt ? `sent ${formatTime(r.submittedAt)}` : "sent";
    let state: string;
    switch (collectRowState(r, now)) {
      case "pulled":
        state = `pulled ${formatTime(r.pulledAt ?? r.createdAt)}`;
        break;
      case "values_deleted":
        state = `${sent}, not pulled within ${COLLECT_PULL_DURATION}, so the values were deleted`;
        break;
      case "sent":
        state = !localIds.has(r.id)
          ? `${sent}, its key is not in this folder`
          : r.readOnly
            ? `${sent}, but ${r.context} is now Read-only: npx getmyenv collect pull -c <context>`
            : `${sent}, waiting: npx getmyenv collect pull`;
        break;
      case "expired":
        state = `expired ${formatTime(r.expiresAt)}, nothing sent`;
        break;
      default:
        state = `waiting for values until ${formatTime(r.expiresAt)}`;
    }
    return `${r.names.join(", ")} (${r.context})  made ${formatTime(r.createdAt)}  ${state}`;
  });
}

async function listRows(linked: Linked): Promise<CollectRow[]> {
  const res = await linked.client.request<{ requests: CollectRow[] }>("GET", "/api/cli/collect");
  return res.requests;
}

/** `collect status`: this project's links. Names only. */
export async function collectStatusCommand(opts: { apiUrl?: string }): Promise<void> {
  if (!getSessionToken()) {
    const local = Object.values(readCollectEntries()).filter((e) => e.pullSecret);
    if (local.length === 0) {
      console.log("No collect links from this folder. Make one: npx getmyenv collect NAME");
      return;
    }
    for (const e of local) console.log(`${e.names.join(", ")}  made ${formatTime(e.createdAt)}  works until ${formatTime(e.expiresAt)}`);
    console.log(pc.dim("Check for values: npx getmyenv collect pull"));
    return;
  }
  const linked = await ensureTokenAndLink({ apiUrl: opts.apiUrl });
  refuseServerToken(linked);
  const local = new Set(Object.keys(readCollectEntries()));
  for (const line of collectStatusLines(await listRows(linked), local)) console.log(line);
}

/**
 * Decrypt what the page sent with the link's private key. Only the names this
 * folder asked for are returned. Throws when the key or the data do not match.
 */
export function openCollected(
  id: string,
  entry: Pick<CollectEntry, "privateKey" | "names">,
  sent: { sealedKey: string; values: Record<string, string> }
): Record<string, string> {
  const privateKey = base64UrlToBytes(entry.privateKey);
  let key: Uint8Array | null = null;
  try {
    key = openCollectKey(parseSealedKey(sent.sealedKey), privateKey, id);
    const out: Record<string, string> = {};
    for (const name of entry.names) {
      const ciphertext = sent.values[name];
      if (typeof ciphertext !== "string") continue;
      const value = decryptSecret(key, name, parsePayload(ciphertext));
      if (value !== "") out[name] = value;
    }
    return out;
  } finally {
    wipe(privateKey, key);
  }
}

/**
 * `collect pull`: store every value sent through this folder's links, in the
 * context each link was made for, or in `-c`. Never prints a value.
 */
export async function collectPullCommand(opts: CollectPullOpts, pullLink?: string, childArgs: string[] = []): Promise<void> {
  if (childArgs.length === 0 && opts.stdin) {
    throw new Error("--stdin writes to a command. Put the command after --: npx getmyenv collect pull --stdin -- <command>");
  }
  if (childArgs.length > 0 && opts.context) {
    throw new Error("-c picks where to store the values, and with a command after -- nothing is stored. Drop -c.");
  }
  if (pullLink !== undefined) addPullLink(pullLink, opts);
  if (childArgs.length > 0) {
    await pullToCommand(opts, childArgs);
    return;
  }
  if (!getSessionToken()) {
    await pullWithoutProject(opts, pullLink !== undefined);
    return;
  }
  const linked = await ensureTokenAndLink({ apiUrl: opts.apiUrl });
  refuseServerToken(linked);
  const origin = new URL(linked.apiUrl).origin;
  const local = Object.entries(readCollectEntries()).filter(
    ([, e]) => e.projectId === linked.who.project.id && e.apiOrigin === origin
  );
  const madeWithoutProject = Object.values(readCollectEntries()).some((e) => e.pullSecret && e.apiOrigin === origin);
  if (local.length === 0 && !madeWithoutProject) {
    console.log("No collect links from this folder are waiting. Make one: npx getmyenv collect NAME");
    return;
  }
  const rows = new Map((await listRows(linked)).map((r) => [r.id, r]));
  const done: string[] = [];
  const added: string[] = [];
  let waiting = 0;
  let failed = 0;
  for (const [id, entry] of local) {
    const row = rows.get(id);
    const state = row ? collectRowState(row) : "pulled";
    if (state === "pulled") {
      done.push(id);
      continue;
    }
    if (state === "values_deleted") {
      // The server deleted values nobody pulled in time. The key opens nothing now.
      console.log(pc.dim(valuesDeleted(entry.names)));
      done.push(id);
      continue;
    }
    if (state === "expired") {
      console.log(pc.dim(`${entry.names.join(", ")}: the link expired with nothing sent.`));
      done.push(id);
      continue;
    }
    if (state === "waiting") {
      waiting++;
      continue;
    }
    try {
      const ctx = resolveContext(linked.who, linked.meta, opts.context ?? entry.context);
      // A context made Read-only after the link: keep the key, so -c can still store the values.
      assertCanStore(linked, ctx);
      // Unlock first: a wrong Vault password must not leave values half stored.
      await writeKey(linked, ctx);
      let sent: { sealedKey: string; values: Record<string, string> };
      try {
        sent = await linked.client.request("POST", `/api/cli/collect/${id}/pull`);
      } catch (err) {
        const gone = goneReason(err);
        if (gone) {
          console.log(pc.dim(goneMessage(entry.names, gone)));
          done.push(id);
          continue;
        }
        throw err;
      }
      let values: Record<string, string>;
      try {
        values = openCollected(id, entry, sent);
      } catch {
        // A retry cannot open them either: forget the link instead of failing on every pull.
        done.push(id);
        throw new Error("The values could not be decrypted with this folder's key. They were not stored. Make a new link.");
      }
      const names = Object.keys(values);
      if (!(await confirmCollected(names, row?.submittedAt, ctx.slug))) continue;
      if (names.length > 0) await uploadValues({ linked, context: ctx, pairs: values });
      // Stored: now the server deletes the ciphertext, and the key goes.
      await linked.client.request("POST", `/api/cli/collect/${id}/done`);
      done.push(id);
      for (const n of names) if (!added.includes(n)) added.push(n);
      console.log(`${pc.green("✓")} ${names.join(", ") || "nothing"} ${pc.dim(`set in ${ctx.slug} from a collect link`)}`);
      const unsafe = unsafeEnvWarning(names);
      if (unsafe) console.error(pcErr.yellow(unsafe));
      const skipped = entry.names.filter((n) => !names.includes(n));
      if (skipped.length > 0) console.log(pc.dim(`Not sent: ${skipped.join(", ")}.`));
    } catch (err) {
      failed++;
      const reason = err instanceof Error ? err.message : String(err);
      console.error(pcErr.yellow(`${entry.names.join(", ")}: ${reason}`));
    }
  }
  removeCollectEntries(done);
  // Links made here before this folder had a project: their values go to this project now.
  const earlier = await fetchWithoutProject(linked.apiUrl);
  if (earlier.received.length > 0) {
    try {
      for (const n of await keepInProject(linked, earlier.received, opts.context)) if (!added.includes(n)) added.push(n);
    } catch (err) {
      failed++;
      console.error(pcErr.yellow(err instanceof Error ? err.message : String(err)));
    }
  }
  waiting += earlier.waiting;
  if (added.length > 0) {
    syncFromLinked(linked, { added: added.filter((n) => !linked.who.keys.some((k) => k.name === n)) });
  }
  if (waiting > 0) console.log(pc.dim(`${plural(waiting, "link")} still waiting for values. Check: npx getmyenv collect status`));
  if (failed > 0) process.exitCode = 1;
}

/**
 * A pull link from the ask page: keep its key in .getmyenv/collect.json like a
 * link made here without a project, so the usual pull stores it. The link is
 * checked before anything is saved, and only goes to the server it names when
 * that is this folder's server.
 */
function addPullLink(raw: string, opts: CollectPullOpts): void {
  const link = parseCollectPullLink(raw);
  if (!link) {
    throw new Error(
      "That is not a whole pull link. Copy it again from the ask page, including everything after #, and put it in quotes."
    );
  }
  const ownOrigin = new URL(resolveApiUrl(opts.apiUrl)).origin;
  if (link.origin !== ownOrigin) {
    throw new Error(`This pull link is from ${link.origin}, but this folder uses ${ownOrigin}. Open the link in a browser instead.`);
  }
  if (new Date(link.expiresAt).getTime() + COLLECT_PULL_MS < Date.now()) {
    throw new Error(`This pull link is too old: values wait at most ${COLLECT_PULL_DURATION} after the link ends.`);
  }
  saveCollectEntry(link.id, {
    privateKey: link.privateKey,
    apiOrigin: link.origin,
    projectId: "",
    context: "",
    pullSecret: link.pullSecret,
    names: link.names,
    expiresAt: link.expiresAt,
    createdAt: new Date().toISOString(),
  });
}

type Received = { id: string; entry: CollectEntry; values: Record<string, string>; submittedAt?: string };

/**
 * Ask the server about this folder's links made without a project, with each
 * link's pull secret. Decrypts what was sent. Forgets links that ended.
 */
async function fetchWithoutProject(apiUrl: string): Promise<{ received: Received[]; waiting: number }> {
  const origin = new URL(apiUrl).origin;
  const local = Object.entries(readCollectEntries()).filter(([, e]) => e.pullSecret && e.apiOrigin === origin);
  const client = new ApiClient(apiUrl);
  const received: Received[] = [];
  const ended: string[] = [];
  let waiting = 0;
  for (const [id, entry] of local) {
    let res:
      | { state: "waiting"; expiresAt: string }
      | { state: "sent"; sealedKey: string; values: Record<string, string>; submittedAt?: string };
    try {
      res = await client.request("POST", `/api/collect/${id}/pull`, { pullSecret: entry.pullSecret });
    } catch (err) {
      const gone = goneReason(err);
      if (gone) {
        console.log(pc.dim(goneMessage(entry.names, gone)));
        ended.push(id);
        continue;
      }
      throw err;
    }
    if (res.state === "waiting") {
      waiting++;
      continue;
    }
    try {
      received.push({ id, entry, values: openCollected(id, entry, res), submittedAt: res.submittedAt });
    } catch {
      ended.push(id);
      console.error(pcErr.yellow(`${entry.names.join(", ")}: the values could not be decrypted with this folder's key. Make a new link.`));
    }
  }
  removeCollectEntries(ended);
  return { received, waiting };
}

/** Tell the server the values were kept or shown, then forget the key. */
async function finishWithoutProject(apiUrl: string, items: Received[]): Promise<void> {
  const client = new ApiClient(apiUrl);
  for (const r of items) {
    await client.request("POST", `/api/collect/${r.id}/done`, { pullSecret: r.entry.pullSecret });
  }
  removeCollectEntries(items.map((r) => r.id));
}

/**
 * Store received values in the linked project's context, or `-c`. Returns the
 * names stored. Asks first in a terminal, unless the person already chose.
 */
async function keepInProject(linked: Linked, items: Received[], context?: string, confirmed = false): Promise<string[]> {
  const ctx = resolveContext(linked.who, linked.meta, context);
  assertCanStore(linked, ctx);
  const pairs: Record<string, string> = {};
  for (const r of items) Object.assign(pairs, r.values);
  const names = Object.keys(pairs);
  const latest = items.map((r) => r.submittedAt).filter((t): t is string => Boolean(t)).sort().at(-1);
  if (!confirmed && !(await confirmCollected(names, latest, ctx.slug))) return [];
  await writeKey(linked, ctx);
  if (names.length > 0) await uploadValues({ linked, context: ctx, pairs });
  await finishWithoutProject(linked.apiUrl, items);
  console.log(`${pc.green("✓")} ${names.join(", ") || "nothing"} ${pc.dim(`set in ${ctx.slug} from a collect link`)}`);
  const unsafe = unsafeEnvWarning(names);
  if (unsafe) console.error(pcErr.yellow(unsafe));
  return names;
}

/**
 * `collect pull` in a folder without a project. The values are already here,
 * so this is the moment to choose: keep them encrypted in a project (no
 * account needed), or see each one once. Never a .env file.
 */
async function pullWithoutProject(opts: CollectPullOpts, savedPullLink = false): Promise<void> {
  refuseUnderAgentGrant("collect pull");
  if (opts.context) {
    throw new Error("This folder has no getmyenv project, so there is no context yet. Drop -c: collect pull asks where to keep the values.");
  }
  const apiUrl = resolveApiUrl(opts.apiUrl);
  const hasLinks = Object.values(readCollectEntries()).some((e) => e.pullSecret);
  if (!hasLinks) {
    console.log("No collect links from this folder are waiting. Make one: npx getmyenv collect NAME");
    return;
  }
  if (!process.stdin.isTTY) {
    throw new Error(
      `collect pull needs a terminal in a folder without a project: it asks where to keep the values. ${
        savedPullLink ? "The pull link is saved in .getmyenv/collect.json, which is gitignored. " : ""
      }Ask the human to run npx getmyenv collect pull in a terminal, in this folder.`
    );
  }
  const { received, waiting } = await fetchWithoutProject(apiUrl);
  if (received.length === 0) {
    if (waiting > 0) console.log(`${plural(waiting, "link")} still waiting for values. Run collect pull again later.`);
    return;
  }
  const names = [...new Set(received.flatMap((r) => Object.keys(r.values)))];
  const latest = received.map((r) => r.submittedAt).filter((t): t is string => Boolean(t)).sort().at(-1);
  console.error(`${pcErr.green("✓")} Values arrived: ${arrivedLine(names, latest)}. Whoever holds the full ask link can send them: store them only if you expected them.`);
  const keep = (await readLine("Keep them encrypted in a getmyenv project? No account needed. [Y/n] ")).trim().toLowerCase();
  if (keep === "" || keep === "y" || keep === "yes") {
    const { startSetup } = await import("./start.js");
    await startSetup({ apiUrl: opts.apiUrl, thenContinue: true });
    const linked = await ensureTokenAndLink({ apiUrl: opts.apiUrl, quiet: true });
    const stored = await keepInProject(linked, received, undefined, true);
    if (stored.length > 0) syncFromLinked(linked, { added: stored.filter((n) => !linked.who.keys.some((k) => k.name === n)) });
    console.error(pcErr.dim("Run your app with them: npx getmyenv run -- <your command>"));
    return;
  }
  // Showing them once must reach a person, never a pipe or a file an agent can read.
  if (!process.stdout.isTTY) {
    throw new Error(
      `collect pull shows values only in a terminal, and its output goes to a pipe or a file. Nothing was shown or stored. The values wait up to ${COLLECT_PULL_DURATION}: run collect pull again without redirecting it.`
    );
  }
  const show = (await readLine("Show each value once here instead? [y/N] ")).trim().toLowerCase();
  if (show !== "y" && show !== "yes") {
    console.error(pcErr.dim(`Nothing was stored. The values wait up to ${COLLECT_PULL_DURATION}: run collect pull again.`));
    return;
  }
  for (const r of received) for (const [name, value] of Object.entries(r.values)) console.log(`${name}=${value}`);
  await finishWithoutProject(apiUrl, received);
  console.error(pcErr.dim("Shown once. The server deleted them. Copy them where they belong, then clear this terminal."));
}

/**
 * `collect pull -- <command>`: give the values that arrived to one command,
 * in its environment (and its input with --stdin). Needs no project and stores
 * nothing. The server deletes them only when the command succeeds, so a failed
 * command can run again while the values wait.
 */
async function pullToCommand(opts: CollectPullOpts, childArgs: string[]): Promise<void> {
  // Like run: under an agent grant, values stay hidden in the output.
  if (opts.mask === false) refuseUnderAgentGrant("collect pull --no-mask");
  const values: Record<string, string> = {};
  const finish: Array<() => Promise<void>> = [];
  const finishedIds: string[] = [];
  let waiting = 0;

  // Links made in this folder's project, if it has one.
  let apiUrl = resolveApiUrl(opts.apiUrl);
  if (getSessionToken()) {
    const linked = await ensureTokenAndLink({ apiUrl: opts.apiUrl, quiet: true });
    refuseServerToken(linked);
    apiUrl = linked.apiUrl;
    const origin = new URL(linked.apiUrl).origin;
    const local = Object.entries(readCollectEntries()).filter(
      ([, e]) => e.projectId === linked.who.project.id && e.apiOrigin === origin && !e.pullSecret
    );
    const rows = local.length > 0 ? new Map((await listRows(linked)).map((r) => [r.id, r])) : new Map<string, CollectRow>();
    const ended: string[] = [];
    for (const [id, entry] of local) {
      const row = rows.get(id);
      const state = row ? collectRowState(row) : "pulled";
      if (state === "waiting") {
        waiting++;
        continue;
      }
      if (state !== "sent") {
        ended.push(id);
        continue;
      }
      let sent: { sealedKey: string; values: Record<string, string> };
      try {
        sent = await linked.client.request("POST", `/api/cli/collect/${id}/pull`);
      } catch (err) {
        const gone = goneReason(err);
        if (gone) {
          console.error(pcErr.dim(goneMessage(entry.names, gone)));
          ended.push(id);
          continue;
        }
        throw err;
      }
      try {
        Object.assign(values, openCollected(id, entry, sent));
      } catch {
        ended.push(id);
        console.error(pcErr.yellow(`${entry.names.join(", ")}: the values could not be decrypted with this folder's key. Make a new link.`));
        continue;
      }
      finishedIds.push(id);
      finish.push(() => linked.client.request("POST", `/api/cli/collect/${id}/done`));
    }
    removeCollectEntries(ended);
  }

  // Links made without a project, and pull links from the ask page.
  const earlier = await fetchWithoutProject(apiUrl);
  waiting += earlier.waiting;
  for (const r of earlier.received) Object.assign(values, r.values);
  if (earlier.received.length > 0) finish.push(() => finishWithoutProject(apiUrl, earlier.received));

  if (Object.keys(values).length === 0) {
    console.error(
      waiting > 0
        ? `${plural(waiting, "link")} still waiting for values. Nothing ran. Run collect pull again once they are sent.`
        : "No values arrived through this folder's collect links. Nothing ran. Make one: npx getmyenv collect NAME"
    );
    process.exitCode = 1;
    return;
  }
  const code = await deliverToCommand(values, childArgs, opts, "collect links");
  if (code !== 0) {
    console.error(
      pcErr.yellow(
        `${childArgs[0]} exited with ${code}. The values were not deleted: they wait up to ${COLLECT_PULL_DURATION}. Fix the command and run collect pull again.`
      )
    );
    process.exitCode = code;
    return;
  }
  // Delivered: now the server deletes the ciphertext, and the keys go.
  for (const done of finish) await done();
  removeCollectEntries(finishedIds);
  console.error(pcErr.dim("The server deleted them."));
  if (waiting > 0) console.error(pcErr.dim(`${plural(waiting, "link")} still waiting for values.`));
}
