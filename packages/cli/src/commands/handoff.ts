import {
  base64UrlToBytes,
  bytesToBase64Url,
  decryptSecret,
  encryptSecret,
  getRandomBytes,
  parsePayload,
  serializePayload,
} from "@getmyenv/crypto";
import {
  HANDOFF_DEFAULT_EXPIRY,
  HANDOFF_EXPIRY_CHOICES,
  HANDOFF_EXPIRY_LIST,
  HANDOFF_ID_RE,
  type HandoffExpiry,
  variableNameSchema,
} from "@getmyenv/shared";
import { pc, pcErr } from "../lib/colors.js";
import { ApiError } from "../lib/api.js";
import { ensureTokenAndLink, type Linked } from "../lib/bootstrap.js";
import { resolveContext } from "../lib/context.js";
import { promptHidden } from "../lib/fs.js";
import { decryptContext, type ContextData } from "../lib/read-context.js";
import { syncFromLinked } from "../lib/template-file.js";
import { assertWritable, uploadValues } from "../lib/upload.js";
import { writeKey } from "../lib/vault.js";
import { refuseUnderAgentGrant } from "./grant.js";
import { invalidNameMessage, looksLikeSecret, SECRET_NAME_MESSAGE } from "./set.js";

export type HandoffOpts = { context?: string; apiUrl?: string; expires?: string; prompt?: boolean };
export type ReceiveOpts = { context?: string; apiUrl?: string; as?: string };

/** Without a terminal there is no human to send the link to, and an agent could read the value back. */
export const HANDOFF_NO_TTY =
  "handoff needs a terminal. It makes a link that opens a secret value, so it does not run from a script or an AI agent. Ask the human to run it in a terminal.";

const KEY_BYTES = 32;

/** `--expires 1h|24h|7d` in milliseconds. */
export function parseHandoffExpiry(raw: string | undefined): number {
  const choice = (raw ?? HANDOFF_DEFAULT_EXPIRY).trim() as HandoffExpiry;
  if (!Object.hasOwn(HANDOFF_EXPIRY_CHOICES, choice)) {
    throw new Error(`--expires takes ${HANDOFF_EXPIRY_LIST}.`);
  }
  return HANDOFF_EXPIRY_CHOICES[choice];
}

/** `<site>/h/<id>#<key>`. The key is in the fragment, which browsers and the CLI never send. */
export function handoffLink(apiUrl: string, id: string, key: Uint8Array): string {
  return `${apiUrl.replace(/\/$/, "")}/h/${id}#${bytesToBase64Url(key)}`;
}

/** Split a handoff link into its origin, id and key. Throws a message that never repeats the key. */
export function parseHandoffLink(link: string): { origin: string; id: string; key: Uint8Array } {
  let url: URL;
  try {
    url = new URL(link.trim());
  } catch {
    throw new Error("That is not a handoff link. Paste the whole link, in quotes: npx getmyenv receive '<link>'");
  }
  const m = /^\/h\/([^/]+)\/?$/.exec(url.pathname);
  if (!m || !HANDOFF_ID_RE.test(m[1]!)) {
    throw new Error("That is not a handoff link. It looks like https://getmyenv.com/h/<id>#<key>.");
  }
  const fragment = url.hash.replace(/^#/, "");
  if (!fragment) {
    throw new Error(
      "The link has no key after #. Copy the whole link, and put it in quotes so the shell keeps the part after #. The link still works."
    );
  }
  let key: Uint8Array;
  try {
    key = base64UrlToBytes(fragment);
  } catch {
    key = new Uint8Array();
  }
  if (key.length !== KEY_BYTES || !/^[A-Za-z0-9_-]+$/.test(fragment)) {
    throw new Error("The key after # is incomplete. Copy the whole link again. The link still works.");
  }
  return { origin: url.origin, id: m[1]!, key };
}

/**
 * Encrypt one value with a new random key and store the ciphertext. Returns
 * the link. Only the id, the name, the ciphertext and the expiry go to the
 * server. The key stays in the link.
 */
export async function createHandoffLink(input: {
  linked: Pick<Linked, "apiUrl" | "client">;
  name: string;
  value: string;
  expiresInMs: number;
  now?: number;
}): Promise<{ link: string; expiresAt: string }> {
  const key = getRandomBytes(KEY_BYTES);
  try {
    const ciphertext = serializePayload(encryptSecret(key, input.name, input.value));
    const expiresAt = new Date((input.now ?? Date.now()) + input.expiresInMs).toISOString();
    const res = await input.linked.client.request<{ id: string; expiresAt: string }>("POST", "/api/cli/handoffs", {
      name: input.name,
      ciphertext,
      expiresAt,
    });
    if (!HANDOFF_ID_RE.test(res.id)) throw new Error("The server sent an invalid handoff id. Nothing was shared.");
    return { link: handoffLink(input.linked.apiUrl, res.id, key), expiresAt: res.expiresAt };
  } finally {
    // The link string holds the key now. Drop the bytes.
    key.fill(0);
  }
}

function formatTime(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/** `handoff NAME`: a one-time link for one value. Needs a terminal. */
export async function handoffCommand(rawName: string, opts: HandoffOpts): Promise<void> {
  // Before any request: a script or an agent must not get a link it could open itself.
  refuseUnderAgentGrant("handoff");
  if (!process.stdin.isTTY) throw new Error(HANDOFF_NO_TTY);
  const name = (rawName ?? "").trim();
  if (name.includes("=")) {
    throw new Error("handoff takes a name, never a value. The value comes from the context, or from --prompt.");
  }
  if (!variableNameSchema.safeParse(name).success) throw new Error(invalidNameMessage(name));
  if (looksLikeSecret(name)) throw new Error(SECRET_NAME_MESSAGE);
  const expiresInMs = parseHandoffExpiry(opts.expires);

  const linked = await ensureTokenAndLink({ apiUrl: opts.apiUrl });
  if (linked.who.token.kind === "server") {
    throw new Error("Server tokens cannot make handoff links. Run handoff in your project folder.");
  }

  let value: string;
  if (opts.prompt) {
    value = await promptHidden(`${name} (hidden): `);
  } else {
    const ctx = resolveContext(linked.who, linked.meta, opts.context);
    if (ctx.protection === "locked") {
      throw new Error(
        `${ctx.slug} is Read-only, so the CLI cannot read it here. Send the value with --prompt, or pick an open context with -c.`
      );
    }
    const data = await linked.client.request<ContextData>(
      "GET",
      `/api/cli/values?context=${encodeURIComponent(ctx.slug)}`
    );
    const { values } = await decryptContext(linked, ctx, data);
    const found = values[name];
    if (found === undefined) {
      const known = data.missing.some((m) => m.name === name);
      throw new Error(
        known
          ? `${name} has no value in ${ctx.slug}. Send another context's value with -c, or type it: npx getmyenv handoff ${name} --prompt`
          : `${name} is not in ${ctx.slug}. See the names: npx getmyenv ls`
      );
    }
    value = found;
  }
  if (value === "") throw new Error("Nothing to send: the value is empty.");

  const { link, expiresAt } = await createHandoffLink({ linked, name, value, expiresInMs });
  value = "";
  console.log(link);
  console.error("");
  console.error(`${pcErr.green("✓")} One-time link for ${name}. It works once, until ${formatTime(expiresAt)}.`);
  console.error(pcErr.dim(`Anyone with the link can open it once. Send it to one person, then check: npx getmyenv handoff status`));
  console.error(pcErr.dim(`They store it without a file: npx getmyenv receive '<link>'`));
}

type HandoffRow = { id: string; name: string; createdAt: string; expiresAt: string; openedAt: string | null };

/** One line per handoff for `handoff status`. */
export function handoffStatusLines(rows: HandoffRow[], now = Date.now()): string[] {
  if (rows.length === 0) return ["No handoff links in this project. Make one: npx getmyenv handoff NAME"];
  const width = Math.max(...rows.map((r) => r.name.length));
  return rows.map((r) => {
    const state = r.openedAt
      ? `opened ${formatTime(r.openedAt)}`
      : new Date(r.expiresAt).getTime() <= now
        ? `expired ${formatTime(r.expiresAt)}, not opened`
        : `not opened, works until ${formatTime(r.expiresAt)}`;
    return `${r.name.padEnd(width)}  made ${formatTime(r.createdAt)}  ${state}`;
  });
}

/** `handoff status`: this project's links. Names only. */
export async function handoffStatusCommand(opts: { apiUrl?: string }): Promise<void> {
  const linked = await ensureTokenAndLink({ apiUrl: opts.apiUrl });
  const res = await linked.client.request<{ handoffs: HandoffRow[] }>("GET", "/api/cli/handoffs");
  for (const line of handoffStatusLines(res.handoffs)) console.log(line);
}

/** `receive <link>`: open a handoff once and store the value in this project. Never prints it. */
export async function receiveCommand(link: string, opts: ReceiveOpts): Promise<void> {
  const parsed = parseHandoffLink(link);
  if (opts.as !== undefined && !variableNameSchema.safeParse(opts.as).success) {
    throw new Error(invalidNameMessage(opts.as));
  }
  const linked = await ensureTokenAndLink({ apiUrl: opts.apiUrl });
  if (linked.who.token.kind === "server") {
    throw new Error("Server tokens cannot receive values. Run receive in your project folder.");
  }
  // The token goes only to this folder's own server. The link must point there too.
  const ownOrigin = new URL(linked.apiUrl).origin;
  if (parsed.origin !== ownOrigin) {
    throw new Error(`This link is from ${parsed.origin}, but this folder uses ${ownOrigin}. Open the link in a browser instead.`);
  }
  const ctx = resolveContext(linked.who, linked.meta, opts.context);
  assertWritable(linked, ctx);
  // Unlock before opening: a wrong Vault password must not use up the link.
  await writeKey(linked, ctx);

  let opened: { name: string; ciphertext: string };
  try {
    opened = await linked.client.request<{ name: string; ciphertext: string }>(
      "POST",
      `/api/cli/handoffs/${parsed.id}/open`
    );
  } catch (err) {
    if (err instanceof ApiError && err.code === "handoff_gone") {
      throw new Error("This link was already opened, has expired, or does not exist. Ask the sender for a new one.");
    }
    throw err;
  }
  if (!variableNameSchema.safeParse(opened.name).success) {
    throw new Error("The link holds an invalid name. Nothing was saved. Ask the sender for a new link.");
  }
  let value: string;
  try {
    value = decryptSecret(parsed.key, opened.name, parsePayload(opened.ciphertext));
  } catch {
    throw new Error("Could not decrypt the value. The key in the link does not match. The link is used now: ask the sender for a new one.");
  } finally {
    parsed.key.fill(0);
  }
  const target = opts.as ?? opened.name;
  try {
    await uploadValues({ linked, context: ctx, pairs: { [target]: value } });
  } catch (err) {
    const reason = err instanceof Error ? err.message : "Upload failed.";
    throw new Error(`${reason} The link is used now and ${target} was not saved. Ask the sender for a new link.`);
  }
  console.log(`${pc.green("✓")} ${target} ${pc.dim(`set in ${ctx.slug} from a handoff link`)}`);
  if (target !== opened.name) console.log(pc.dim(`Sent as ${opened.name}.`));
  console.log(pc.dim("The link no longer works."));
  syncFromLinked(linked, { added: linked.who.keys.some((k) => k.name === target) ? [] : [target] });
}
