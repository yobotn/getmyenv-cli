import {
  base64UrlToBytes,
  bytesToBase64Url,
  decryptSecret,
  deriveHandoffPinKeys,
  encryptSecret,
  generateHandoffPin,
  getRandomBytes,
  normalizeHandoffPin,
  parsePayload,
  serializePayload,
} from "@getmyenv/crypto";
import {
  HANDOFF_DEFAULT_EXPIRY,
  HANDOFF_EXPIRY_CHOICES,
  HANDOFF_EXPIRY_LIST,
  HANDOFF_ID_RE,
  HANDOFF_NO_PROJECT_MAX_CIPHERTEXT_CHARS,
  HANDOFF_NO_PROJECT_MAX_DURATION,
  HANDOFF_NO_PROJECT_MAX_MS,
  HANDOFF_PIN_DIGITS,
  type HandoffExpiry,
  unsafeEnvWarning,
  variableNameSchema,
} from "@getmyenv/shared";
import { pc, pcErr } from "../lib/colors.js";
import { ApiClient, ApiError, getSessionToken, resolveApiUrl } from "../lib/api.js";
import { ensureTokenAndLink, type Linked } from "../lib/bootstrap.js";
import { resolveContext } from "../lib/context.js";
import { promptHidden } from "../lib/fs.js";
import { decryptContext, type ContextData } from "../lib/read-context.js";
import { syncFromLinked } from "../lib/template-file.js";
import { assertWritable, uploadValues } from "../lib/upload.js";
import { writeKey } from "../lib/vault.js";
import { readClipboard } from "../lib/clipboard.js";
import { deliverToCommand, unsafeDeliverError } from "../lib/deliver.js";
import { refuseUnderAgentGrant } from "./grant.js";
import { invalidNameMessage, looksLikeSecret, SECRET_NAME_MESSAGE } from "./set.js";

export type HandoffOpts = { context?: string; apiUrl?: string; expires?: string; prompt?: boolean; pin?: boolean };
export type ReceiveOpts = {
  context?: string;
  apiUrl?: string;
  as?: string;
  /** --clipboard: read the link from the clipboard, so it never appears in a chat or a command line. */
  clipboard?: boolean;
  /** With a command after --: also write NAME=value to its input. */
  stdin?: boolean;
  /** false with --no-mask. */
  mask?: boolean;
  allowUnsafeEnv?: boolean;
};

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
    throw new Error("That is not a handoff link. Paste the whole link, in quotes: npx getmyenv receive \"<link>\"");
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
  /** Without a project: the public route, which takes one smaller value. */
  withoutProject?: boolean;
  /**
   * Lock the link with this PIN too. The value is encrypted with a key derived
   * from the link's key and the PIN, and the server gets only a verifier
   * (deriveHandoffPinKeys), so it releases the ciphertext only for the right PIN.
   */
  pin?: string;
}): Promise<{ link: string; expiresAt: string }> {
  const key = getRandomBytes(KEY_BYTES);
  const pinKeys = input.pin === undefined ? null : deriveHandoffPinKeys(key, input.pin);
  try {
    const ciphertext = serializePayload(encryptSecret(pinKeys?.key ?? key, input.name, input.value));
    if (input.withoutProject && ciphertext.length > HANDOFF_NO_PROJECT_MAX_CIPHERTEXT_CHARS) {
      throw new Error(
        "This value is too long to send without a project. Run npx getmyenv to set up this folder, then run handoff again."
      );
    }
    const expiresAt = new Date((input.now ?? Date.now()) + input.expiresInMs).toISOString();
    const path = input.withoutProject ? "/api/handoffs" : "/api/cli/handoffs";
    const res = await input.linked.client.request<{ id: string; expiresAt: string; pin?: boolean }>("POST", path, {
      name: input.name,
      ciphertext,
      expiresAt,
      ...(pinKeys ? { pinVerifier: pinKeys.verifier } : {}),
    });
    if (!HANDOFF_ID_RE.test(res.id)) throw new Error("The server sent an invalid handoff id. Nothing was shared.");
    // An older server drops the verifier and would give the ciphertext to anyone with the link.
    if (pinKeys && res.pin !== true) {
      throw new Error("This getmyenv server does not check PINs yet. No link was shown. Run handoff again without --pin.");
    }
    return { link: handoffLink(input.linked.apiUrl, res.id, key), expiresAt: res.expiresAt };
  } finally {
    // The link string holds the key now. Drop the bytes.
    key.fill(0);
    pinKeys?.key.fill(0);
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

  // No project here: send one typed value anyway, without setup.
  if (!getSessionToken()) {
    await handoffWithoutProject(name, opts, expiresInMs);
    return;
  }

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

  const pin = opts.pin ? generateHandoffPin() : undefined;
  const { link, expiresAt } = await createHandoffLink({ linked, name, value, expiresInMs, pin });
  value = "";
  console.log(link);
  console.error("");
  console.error(`${pcErr.green("✓")} One-time link for ${name}. It works once, until ${formatTime(expiresAt)}.`);
  printPin(pin);
  console.error(pcErr.dim(`Anyone with the link can open it once. Send it to one person, then check: npx getmyenv handoff status`));
  console.error(pcErr.dim(`They store it without a file: npx getmyenv receive "<link>"`));
}

/** The PIN goes to the terminal (stderr), never next to the link on stdout. */
function printPin(pin: string | undefined): void {
  if (!pin) return;
  console.error(`PIN: ${pcErr.bold(pin)}  Send it another way than the link, for example by phone. It is not shown again.`);
}

/** `--expires` choices a link without a project may use: "1h or 24h". */
function noProjectExpiryList(): string {
  const keys = Object.entries(HANDOFF_EXPIRY_CHOICES)
    .filter(([, ms]) => ms <= HANDOFF_NO_PROJECT_MAX_MS)
    .map(([k]) => k);
  return keys.length > 1 ? `${keys.slice(0, -1).join(", ")} or ${keys.at(-1)}` : keys.join("");
}

/**
 * `handoff NAME` in a folder without a getmyenv project. The value is typed in
 * a hidden prompt and encrypted here, like any handoff. The server limits these
 * links by IP, so no account or setup is needed.
 */
async function handoffWithoutProject(name: string, opts: HandoffOpts, expiresInMs: number): Promise<void> {
  if (opts.context) {
    throw new Error(
      "This folder has no getmyenv project, so there is no context to read. Drop -c to type the value, or run npx getmyenv first."
    );
  }
  if (expiresInMs > HANDOFF_NO_PROJECT_MAX_MS) {
    throw new Error(
      `Without a project, a link works for at most ${HANDOFF_NO_PROJECT_MAX_DURATION}. Use --expires ${noProjectExpiryList()}, or run handoff in a getmyenv project folder.`
    );
  }
  console.error(pcErr.dim("No getmyenv project in this folder. Type the value. It is encrypted here, and only the link opens it."));
  let value = await promptHidden(`${name} (hidden): `);
  if (value === "") throw new Error("Nothing to send: the value is empty.");
  const apiUrl = resolveApiUrl(opts.apiUrl);
  const pin = opts.pin ? generateHandoffPin() : undefined;
  const { link, expiresAt } = await createHandoffLink({
    linked: { apiUrl, client: new ApiClient(apiUrl) },
    name,
    value,
    expiresInMs,
    withoutProject: true,
    pin,
  });
  value = "";
  console.log(link);
  console.error("");
  console.error(`${pcErr.green("✓")} One-time link for ${name}. It works once, until ${formatTime(expiresAt)}.`);
  printPin(pin);
  console.error(pcErr.dim("Anyone with the link can open it once. Send it to one person."));
  console.error(pcErr.dim("handoff status cannot list links made without a project."));
  console.error(pcErr.dim("Keep the rest of this project's values the same way, encrypted: npx getmyenv"));
}

type HandoffRow = {
  id: string;
  name: string;
  createdAt: string;
  expiresAt: string;
  openedAt: string | null;
  /** Deleted unopened after too many wrong PINs. Older servers do not send it. */
  locked?: boolean;
};

/** One line per handoff for `handoff status`. */
export function handoffStatusLines(rows: HandoffRow[], now = Date.now()): string[] {
  if (rows.length === 0) return ["No handoff links in this project. Make one: npx getmyenv handoff NAME"];
  const width = Math.max(...rows.map((r) => r.name.length));
  return rows.map((r) => {
    const state = r.openedAt
      ? `opened ${formatTime(r.openedAt)}`
      : r.locked
        ? "deleted after too many wrong PINs, not opened"
        : new Date(r.expiresAt).getTime() <= now
        ? `expired ${formatTime(r.expiresAt)}, not opened`
        : `not opened, works until ${formatTime(r.expiresAt)}`;
    return `${r.name.padEnd(width)}  made ${formatTime(r.createdAt)}  ${state}`;
  });
}

/** `handoff status`: this project's links. Names only. */
export async function handoffStatusCommand(opts: { apiUrl?: string }): Promise<void> {
  if (!getSessionToken()) {
    console.log("This folder has no getmyenv project. Links made without a project are not listed. Each works once, until it expires.");
    return;
  }
  const linked = await ensureTokenAndLink({ apiUrl: opts.apiUrl });
  const res = await linked.client.request<{ handoffs: HandoffRow[] }>("GET", "/api/cli/handoffs");
  for (const line of handoffStatusLines(res.handoffs)) console.log(line);
}

const GONE = "This link was already opened, has expired, or does not exist. Ask the sender for a new one.";

/**
 * Open a handoff once. Without a PIN, the key from the link decrypts it. When
 * the server answers pin_required (no try used), ask for the PIN in a hidden
 * prompt and send its verifier. The server counts each wrong PIN and deletes
 * the value after too many. Returns the key that decrypts the ciphertext.
 */
export async function openHandoffLink(
  client: Pick<ApiClient, "request">,
  id: string,
  linkKey: Uint8Array
): Promise<{ name: string; ciphertext: string; key: Uint8Array }> {
  const path = `/api/cli/handoffs/${id}/open`;
  try {
    const res = await client.request<{ name: string; ciphertext: string }>("POST", path);
    return { ...res, key: new Uint8Array(linkKey) };
  } catch (err) {
    if (!(err instanceof ApiError)) throw err;
    if (err.code === "handoff_gone") throw new Error(GONE);
    if (err.code !== "pin_required") throw err;
  }
  if (!process.stdin.isTTY) {
    throw new Error("This link needs a PIN, and receive asks for it in a terminal. Run receive in a terminal. The link still works.");
  }
  console.error(pcErr.dim("This link needs a PIN. The sender has it."));
  for (;;) {
    const pin = normalizeHandoffPin(await promptHidden("PIN (hidden): "));
    if (!pin) {
      console.error(`A PIN is ${HANDOFF_PIN_DIGITS} digits. No try was used.`);
      continue;
    }
    const derived = deriveHandoffPinKeys(linkKey, pin);
    try {
      const res = await client.request<{ name: string; ciphertext: string }>("POST", path, {
        pinVerifier: derived.verifier,
      });
      return { ...res, key: derived.key };
    } catch (err) {
      derived.key.fill(0);
      if (!(err instanceof ApiError)) throw err;
      // The server says whether too many wrong PINs deleted it.
      if (err.code === "handoff_gone") throw new Error(err.message || GONE);
      if (err.code !== "pin_wrong") throw err;
      console.error(pcErr.yellow(err.message));
    }
  }
}

/** The link from the command line, or with --clipboard from the clipboard. Never both. */
function receiveLink(link: string | undefined, opts: ReceiveOpts): string {
  if (opts.clipboard) {
    if (link !== undefined) throw new Error("Give the link or --clipboard, not both.");
    const copied = readClipboard().trim();
    if (!copied) throw new Error("The clipboard is empty. Copy the whole link first, then run receive --clipboard again.");
    return copied;
  }
  if (link === undefined) {
    throw new Error('Give the link in quotes, or copy it and use --clipboard: npx getmyenv receive --clipboard -- <command>');
  }
  return link;
}

/**
 * `receive <link>`: open a handoff once and store the value in this project.
 * With a command after --, hand the value to that command instead: no
 * project, nothing stored. Never prints it.
 */
export async function receiveCommand(link: string | undefined, opts: ReceiveOpts, childArgs: string[] = []): Promise<void> {
  const raw = receiveLink(link, opts);
  if (childArgs.length > 0) {
    await receiveToCommand(raw, opts, childArgs);
    return;
  }
  if (opts.stdin) throw new Error("--stdin writes to a command. Put the command after --: npx getmyenv receive \"<link>\" --stdin -- <command>");
  const parsed = parseHandoffLink(raw);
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

  let opened: { name: string; ciphertext: string; key: Uint8Array };
  try {
    opened = await openHandoffLink(linked.client, parsed.id, parsed.key);
  } catch (err) {
    parsed.key.fill(0);
    throw err;
  }
  if (!variableNameSchema.safeParse(opened.name).success) {
    opened.key.fill(0);
    parsed.key.fill(0);
    throw new Error("The link holds an invalid name. Nothing was saved. Ask the sender for a new link.");
  }
  let value: string;
  try {
    value = decryptSecret(opened.key, opened.name, parsePayload(opened.ciphertext));
  } catch {
    throw new Error("Could not decrypt the value. The key in the link does not match. The link is used now: ask the sender for a new one.");
  } finally {
    opened.key.fill(0);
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
  // Like set and import: run refuses such a name unless --allow-unsafe-env.
  const unsafe = unsafeEnvWarning([target]);
  if (unsafe) console.error(pcErr.yellow(unsafe));
  console.log(pc.dim("The link no longer works."));
  syncFromLinked(linked, { added: linked.who.keys.some((k) => k.name === target) ? [] : [target] });
}

/**
 * `receive <link> -- <command>`: open the handoff and give the value to one
 * command, in its environment (and its input with --stdin). Needs no project
 * and no account, and stores nothing. The link is used even if the command fails.
 */
async function receiveToCommand(raw: string, opts: ReceiveOpts, childArgs: string[]): Promise<void> {
  // Like run: under an agent grant, values stay hidden in the output.
  if (opts.mask === false) refuseUnderAgentGrant("receive --no-mask");
  if (opts.context) {
    throw new Error("-c picks where to store the value, and with a command after -- nothing is stored. Drop -c.");
  }
  const parsed = parseHandoffLink(raw);
  if (opts.as !== undefined) {
    if (!variableNameSchema.safeParse(opts.as).success) throw new Error(invalidNameMessage(opts.as));
    const unsafe = unsafeDeliverError([opts.as], opts);
    if (unsafe) throw new Error(`${unsafe} The link still works.`);
  }
  // Only this CLI's own server, never a host taken from the link.
  const apiUrl = resolveApiUrl(opts.apiUrl);
  const ownOrigin = new URL(apiUrl).origin;
  if (parsed.origin !== ownOrigin) {
    parsed.key.fill(0);
    throw new Error(`This link is from ${parsed.origin}, but this CLI uses ${ownOrigin}. Open the link in a browser instead.`);
  }
  let opened: { name: string; ciphertext: string; key: Uint8Array };
  try {
    opened = await openHandoffLink(new ApiClient(apiUrl), parsed.id, parsed.key);
  } catch (err) {
    parsed.key.fill(0);
    throw err;
  }
  if (!variableNameSchema.safeParse(opened.name).success) {
    opened.key.fill(0);
    parsed.key.fill(0);
    throw new Error("The link holds an invalid name. Nothing was passed. Ask the sender for a new link.");
  }
  let value: string;
  try {
    value = decryptSecret(opened.key, opened.name, parsePayload(opened.ciphertext));
  } catch {
    throw new Error("Could not decrypt the value. The key in the link does not match. The link is used now: ask the sender for a new one.");
  } finally {
    opened.key.fill(0);
    parsed.key.fill(0);
  }
  const target = opts.as ?? opened.name;
  const unsafe = unsafeDeliverError([target], opts);
  if (unsafe) throw new Error(`${unsafe} The link is used now: ask the sender for a new one.`);
  const code = await deliverToCommand({ [target]: value }, childArgs, opts, "a handoff link");
  if (code !== 0) {
    console.error(pcErr.yellow(`${childArgs[0]} exited with ${code}. The link is used now: if ${target} did not arrive, ask the sender for a new link.`));
  }
  process.exitCode = code;
}
