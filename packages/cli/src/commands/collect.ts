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
  COLLECT_PULL_DURATION,
  COLLECT_PULL_MS,
  collectNoteSchema,
  isUnsafeEnvName,
  ownEnvNameError,
  plural,
  variableNameSchema,
} from "@getmyenv/shared";
import { ApiError } from "../lib/api.js";
import { pc, pcErr } from "../lib/colors.js";
import { ensureTokenAndLink, type Linked } from "../lib/bootstrap.js";
import { readCollectEntries, removeCollectEntries, saveCollectEntry, type CollectEntry } from "../lib/collect-file.js";
import { resolveContext } from "../lib/context.js";
import { syncFromLinked } from "../lib/template-file.js";
import { assertWritable, uploadValues } from "../lib/upload.js";
import { writeKey } from "../lib/vault.js";
import { parseHandoffExpiry } from "./handoff.js";
import { invalidNameMessage, looksLikeSecret, SECRET_NAME_MESSAGE } from "./set.js";

export type CollectOpts = { context?: string; apiUrl?: string; expires?: string; note?: string };

/** A collect link as `collect status` and `collect pull` see it. Names and times only. */
export type CollectRow = {
  id: string;
  names: string[];
  context: string;
  createdAt: string;
  expiresAt: string;
  submittedAt: string | null;
  pulledAt: string | null;
};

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

/** One line per link for `collect status`. */
export function collectStatusLines(rows: CollectRow[], localIds: Set<string>, now = Date.now()): string[] {
  if (rows.length === 0) return ["No collect links in this project. Make one: npx getmyenv collect NAME"];
  return rows.map((r) => {
    const state = r.pulledAt
      ? `pulled ${formatTime(r.pulledAt)}`
      : r.submittedAt && new Date(r.submittedAt).getTime() + COLLECT_PULL_MS <= now
        ? `sent ${formatTime(r.submittedAt)}, not pulled within ${COLLECT_PULL_DURATION}, so the values were deleted`
        : r.submittedAt
        ? localIds.has(r.id)
          ? `sent ${formatTime(r.submittedAt)}, waiting: npx getmyenv collect pull`
          : `sent ${formatTime(r.submittedAt)}, its key is not in this folder`
        : new Date(r.expiresAt).getTime() <= now
          ? `expired ${formatTime(r.expiresAt)}, nothing sent`
          : `waiting for values until ${formatTime(r.expiresAt)}`;
    return `${r.names.join(", ")} (${r.context})  made ${formatTime(r.createdAt)}  ${state}`;
  });
}

async function listRows(linked: Linked): Promise<CollectRow[]> {
  const res = await linked.client.request<{ requests: CollectRow[] }>("GET", "/api/cli/collect");
  return res.requests;
}

/** `collect status`: this project's links. Names only. */
export async function collectStatusCommand(opts: { apiUrl?: string }): Promise<void> {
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

/** `collect pull`: store every value sent through this folder's links. Never prints a value. */
export async function collectPullCommand(opts: { apiUrl?: string }): Promise<void> {
  const linked = await ensureTokenAndLink({ apiUrl: opts.apiUrl });
  refuseServerToken(linked);
  const origin = new URL(linked.apiUrl).origin;
  const local = Object.entries(readCollectEntries()).filter(
    ([, e]) => e.projectId === linked.who.project.id && e.apiOrigin === origin
  );
  if (local.length === 0) {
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
    if (!row || row.pulledAt) {
      done.push(id);
      continue;
    }
    if (!row.submittedAt) {
      if (new Date(row.expiresAt).getTime() <= Date.now()) {
        console.log(pc.dim(`${entry.names.join(", ")}: the link expired with nothing sent.`));
        done.push(id);
      } else {
        waiting++;
      }
      continue;
    }
    try {
      const ctx = resolveContext(linked.who, linked.meta, entry.context);
      assertWritable(linked, ctx);
      // Unlock first: a wrong Vault password must not leave values half stored.
      await writeKey(linked, ctx);
      let sent: { sealedKey: string; values: Record<string, string> };
      try {
        sent = await linked.client.request("POST", `/api/cli/collect/${id}/pull`);
      } catch (err) {
        if (err instanceof ApiError && err.code === "collect_gone") {
          // The sweeper deleted values not pulled in time. The key opens nothing now.
          console.log(
            pc.dim(`${entry.names.join(", ")}: the values were not pulled within ${COLLECT_PULL_DURATION}, so they were deleted. Make a new link.`)
          );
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
      if (names.length > 0) await uploadValues({ linked, context: ctx, pairs: values });
      // Stored: now the server deletes the ciphertext, and the key goes.
      await linked.client.request("POST", `/api/cli/collect/${id}/done`);
      done.push(id);
      for (const n of names) if (!added.includes(n)) added.push(n);
      console.log(`${pc.green("✓")} ${names.join(", ") || "nothing"} ${pc.dim(`set in ${ctx.slug} from a collect link`)}`);
      const skipped = entry.names.filter((n) => !names.includes(n));
      if (skipped.length > 0) console.log(pc.dim(`Not sent: ${skipped.join(", ")}.`));
    } catch (err) {
      failed++;
      const reason = err instanceof Error ? err.message : String(err);
      console.error(pcErr.yellow(`${entry.names.join(", ")}: ${reason}`));
    }
  }
  removeCollectEntries(done);
  if (added.length > 0) {
    syncFromLinked(linked, { added: added.filter((n) => !linked.who.keys.some((k) => k.name === n)) });
  }
  if (waiting > 0) console.log(pc.dim(`${plural(waiting, "link")} still waiting for values. Check: npx getmyenv collect status`));
  if (failed > 0) process.exitCode = 1;
}
