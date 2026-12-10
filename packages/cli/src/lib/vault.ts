import { pcErr as pc } from "./colors.js";
import {
  createUserKeys,
  bytesToBase64,
  decryptContextValue,
  parsePayload,
  sealContextValue,
  serializePayload,
  type ValueBinding,
  generateContextKey,
  openKeyProof,
  openSealedKey,
  publicKeyFromPrivate,
  judgeShare,
  PROTOCOL_VERSION,
  sealContextKey,
  signShare,
  splitServerToken,
  unwrapPrivateKey,
  wipe,
  type KeySignature,
  type SealedKey,
  type WrappedPrivateKey,
} from "@getmyenv/crypto";
import { FACTS, VAULT_UNLOCK_DURATION, writesContextValueV3 } from "@getmyenv/shared";
import { ApiError, type Protection } from "./api.js";
import type { Linked } from "./bootstrap.js";
import { resolveVaultPassword } from "./guest-key.js";
import {
  keychainAccount,
  keychainEnabled,
  readCachedContextKey,
  storeCachedContextKeys,
} from "./keychain.js";
import { activeGrantEntries } from "./grant-file.js";
import { createAccountKeys } from "./recovery-code.js";
import { checkShares, markSigned, type TrustScope } from "./share-trust.js";

/**
 * Context keys for the CLI.
 *
 * Folder and guest tokens: the account (or guest) private key is wrapped with
 * the Vault password (or the guest passphrase in claim.json). It is unwrapped
 * here, opens the sealed context keys, and is wiped. Open context keys may
 * stay in the OS keychain for VAULT_UNLOCK_HOURS. The private key is never stored.
 *
 * Server tokens: GETMYENV_TOKEN holds the token's own private key. It opens
 * the one context key sealed to that token. No Vault password.
 */

export type VaultContext = {
  id: number;
  slug: string;
  protection: Protection;
  hasKey: boolean;
  sealedKey: SealedKey | null;
  /** Signature over sealedKey (format 3). Null for shares written before. */
  signature?: KeySignature | null;
  /** Version of the key in sealedKey. Sent back with every write. */
  keyVersion: number;
};

export type VaultInfo = {
  /** Key share format the server checks. 3: signed shares. Absent on older servers. */
  protocol?: number;
  holder: "user" | "guest" | "token";
  publicKey: string | null;
  wrappedPrivateKey: WrappedPrivateKey | null;
  /** A challenge sealed to publicKey. Opening it proves this machine holds the private key. */
  keyProof?: { challenge: SealedKey; ticket: string } | null;
  contexts: VaultContext[];
  claim: {
    publicKey: string;
    wrappedPrivateKey: WrappedPrivateKey;
    shares: Array<{ contextId: number; sealedKey: SealedKey; keyVersion?: number; signature?: KeySignature | null }>;
  } | null;
};

export type KeyTarget = {
  id: number;
  slug: string;
  protection: Protection;
  /** Sealed key already sent by the server, so no extra request is needed. */
  sealedKey?: SealedKey | null;
};

export type KeyOpts = {
  /** Make the Vault password and the context key when they do not exist yet. */
  create?: boolean;
  /** false: never store the unlocked keys in the OS keychain. grant uses it. */
  remember?: boolean;
};

/** The Vault password did not open the private key. */
export class VaultUnlockFailed extends Error {
  constructor() {
    super("Could not unlock. Check your Vault password. Forgot it? Use your recovery code in the dashboard, Settings.");
  }
}

/** One unlock per process: several contexts in one command prompt once. */
const memo = new Map<number, Uint8Array>();
/** Key version of each memo entry opened from the vault response. Keys from the keychain have none. */
const versions = new Map<number, number>();
/** Servers seen to check signed shares in this process. */
const serversChecked = new Set<string>();

/**
 * Wipe every context key this process unlocked. The MCP server calls it after a
 * request_values page submits, so later tools cannot decrypt without the human.
 */
export function forgetUnlockedKeys(): void {
  for (const key of memo.values()) wipe(key);
  memo.clear();
  versions.clear();
}

export function fetchVault(linked: Linked): Promise<VaultInfo> {
  return linked.client.request<VaultInfo>("GET", "/api/cli/vault");
}

/** True when the server stores and checks signed key shares. */
/**
 * Open a vault value: version 2, or version 3 bound to this context and its
 * key version (from the vault this run opened, else fetched). A value moved
 * from another context, or kept from an older key, does not open.
 */
export async function openContextValue(
  linked: Linked,
  target: Pick<KeyTarget, "id">,
  key: Uint8Array,
  name: string,
  ciphertext: string
): Promise<string> {
  const payload = parsePayload(ciphertext);
  if (payload.version === 2) return decryptContextValue(key, { contextId: target.id, keyVersion: 0 }, name, payload);
  let keyVersion = versions.get(target.id);
  if (keyVersion === undefined) {
    keyVersion = (await fetchVault(linked)).contexts.find((c) => c.id === target.id)?.keyVersion;
    if (keyVersion === undefined) throw new Error("Could not read the key version of this context.");
    versions.set(target.id, keyVersion);
  }
  return decryptContextValue(key, { contextId: target.id, keyVersion }, name, payload);
}

/** Encrypt a vault value for a context key of keyVersion: version 3 once every accepted CLI reads it. */
export function sealValue(key: Uint8Array, bind: ValueBinding, name: string, value: string): string {
  return serializePayload(sealContextValue(key, bind, name, value, writesContextValueV3()));
}

export function serverSigns(vault: Pick<VaultInfo, "protocol">): boolean {
  return typeof vault.protocol === "number" && vault.protocol >= PROTOCOL_VERSION;
}

/** This CLI writes signed shares and context-bound values only to a server that takes them. */
export function assertServerSigns(vault: Pick<VaultInfo, "protocol">): void {
  if (!serverSigns(vault)) throw new Error(FACTS.serverTooOldForSigning);
}

/**
 * The context key and its version, for a write. The server refuses ciphertext
 * written with a key that was replaced since, so the version comes from the
 * same vault response as the sealed key.
 */
export async function writeKey(
  linked: Linked,
  target: KeyTarget
): Promise<{ key: Uint8Array; keyVersion: number }> {
  if (!versions.has(target.id)) memo.delete(target.id);
  const cached = await cachedWriteKey(linked, target);
  if (cached) return cached;
  const key = await contextKey(linked, { ...target, sealedKey: undefined }, { create: true });
  if (!serversChecked.has(linked.apiUrl)) {
    assertServerSigns(await fetchVault(linked));
    serversChecked.add(linked.apiUrl);
  }
  const keyVersion = versions.get(target.id);
  if (keyVersion === undefined) throw new Error(`No key version for ${target.slug}. Run the command again.`);
  return { key, keyVersion };
}

/** An open context key from the keychain, with the version from a fresh vault response. No password. */
async function cachedWriteKey(
  linked: Linked,
  target: KeyTarget
): Promise<{ key: Uint8Array; keyVersion: number } | null> {
  if (memo.has(target.id) || linked.who.token.kind === "server" || target.protection !== "open") return null;
  const account = keychainFor(linked);
  if (!account) return null;
  const vault = await fetchVault(linked);
  assertServerSigns(vault);
  serversChecked.add(linked.apiUrl);
  const ctx = vault.contexts.find((c) => c.id === target.id);
  if (!ctx || ctx.protection !== "open" || !ctx.hasKey || !ctx.sealedKey) return null;
  const key = await readCachedContextKey(account, ctx.id, JSON.stringify(ctx.sealedKey));
  if (!key) return null;
  memo.set(ctx.id, key);
  versions.set(ctx.id, ctx.keyVersion);
  return { key, keyVersion: ctx.keyVersion };
}

/** The context key, unlocking with the Vault password when needed. */
export async function contextKey(
  linked: Linked,
  target: KeyTarget,
  opts: KeyOpts = {}
): Promise<Uint8Array> {
  const cached = memo.get(target.id);
  if (cached) return cached;

  if (linked.who.token.kind === "server") return serverContextKey(linked, target);

  const account = keychainFor(linked);
  if (account && target.protection === "open" && target.sealedKey) {
    const key = await readCachedContextKey(account, target.id, JSON.stringify(target.sealedKey));
    if (key) {
      memo.set(target.id, key);
      return key;
    }
  }

  let vault = await fetchVault(linked);
  const privateKey = await holderPrivateKey(linked, vault, opts);
  try {
    let ctx = vault.contexts.find((c) => c.id === target.id);
    if (!ctx) throw new Error(`This token cannot read ${target.slug}.`);
    const member = linked.who.token.member === true;
    if (!ctx.hasKey) {
      if (member) throw new Error(`${target.slug} has no values yet. The project owner sets the first one.`);
      if (!opts.create || ctx.protection !== "open") {
        throw new Error(`${target.slug} has no values yet.`);
      }
      vault = await initContextKey(linked, ctx, privateKey);
      ctx = vault.contexts.find((c) => c.id === target.id)!;
    }
    if (serverSigns(vault)) serversChecked.add(linked.apiUrl);
    const opened = await openVerified(linked, vault, privateKey);
    const key = opened.get(target.id);
    if (!key) {
      throw new Error(
        member
          ? `Waiting for the owner to send the key for ${target.slug}. It arrives the next time they unlock the vault in the dashboard.`
          : `This account has no key for ${target.slug}. If you reset your vault, reset ${target.slug} in the dashboard to set new values.`
      );
    }
    for (const [id, k] of opened) memo.set(id, k);
    for (const c of vault.contexts) {
      if (opened.has(c.id)) versions.set(c.id, c.keyVersion);
    }
    if (account && opts.remember !== false) await remember(account, vault, opened);
    return key;
  } finally {
    wipe(privateKey);
  }
}

/**
 * A server token opens its one share with the private key in the token. A
 * token made since format 3 also carries the owner's signing key: the share
 * must be signed by it. Older two-part tokens cannot check the signer.
 */
async function serverContextKey(linked: Linked, target: KeyTarget): Promise<Uint8Array> {
  const { privateKey, ownerSigningKey } = splitServerToken(process.env.GETMYENV_TOKEN?.trim() ?? "");
  if (!privateKey) {
    throw new Error("This server token has no key. Create a new server token in Project settings, Tokens.");
  }
  try {
    // Always from the vault response: it carries the signature and the key version.
    const ctx = (await fetchVault(linked)).contexts.find((c) => c.id === target.id);
    const sealed = ctx?.sealedKey ?? null;
    if (!ctx || !sealed) {
      throw new Error(`This server token has no key for ${target.slug}. Create a new server token in Project settings, Tokens.`);
    }
    if (ownerSigningKey) {
      const v = judgeShare(
        {
          contextId: ctx.id,
          keyVersion: ctx.keyVersion,
          recipientPublicKey: publicKeyFromPrivate(privateKey),
          sealedKey: sealed,
        },
        ctx.signature,
        [ownerSigningKey]
      );
      if (v.verdict === "invalid" || v.verdict === "unsigned") throw new Error(FACTS.shareSignatureInvalid);
      if (v.verdict === "untrusted") throw new Error(`${target.slug}: ${FACTS.shareSignerUnknown}`);
    }
    const key = openSealedKey(sealed, privateKey, target.id);
    memo.set(target.id, key);
    versions.set(target.id, ctx.keyVersion);
    return key;
  } finally {
    wipe(privateKey);
  }
}

/** Open contexts on a signed-in account, with a password typed at a terminal. */
function keychainFor(linked: Linked): string | null {
  if (linked.who.isGuest || !keychainEnabled()) return null;
  return keychainAccount(linked.apiUrl, linked.who.project.id);
}

async function remember(
  account: string,
  vault: VaultInfo,
  opened: Map<number, Uint8Array>
): Promise<void> {
  if (process.stdin.isTTY !== true) return;
  // An agent runs as the same OS user. Keys in the keychain would let it past the grant.
  const grants = activeGrantEntries();
  if (grants === "invalid" || grants.length > 0) {
    console.error(pc.dim("Not kept in the OS keychain: an agent grant is active in this folder.\n"));
    return;
  }
  const entries = vault.contexts
    .filter((c) => c.protection === "open" && c.sealedKey && opened.has(c.id))
    .map((c) => ({ contextId: c.id, sealedRaw: JSON.stringify(c.sealedKey), key: opened.get(c.id)! }));
  if (entries.length === 0) return;
  if (await storeCachedContextKeys(account, entries)) {
    console.error(
      pc.dim(
        `Unlocked on this machine for ${VAULT_UNLOCK_DURATION} (OS keychain). Forget it with: npx getmyenv lock\n`
      )
    );
  }
}

/**
 * Open every share after checking who signed it (share-trust.ts). Shares this
 * holder accepted but did not sign itself (written before format 3, or by a
 * previous owner) are signed with its own key and uploaded; once stored, this
 * device refuses an unsigned share for those contexts.
 */
async function openVerified(linked: Linked, vault: VaultInfo, privateKey: Uint8Array): Promise<Map<number, Uint8Array>> {
  const scope: TrustScope = {
    apiUrl: linked.apiUrl,
    projectId: linked.who.project.id,
    privateKey,
    publicKey: publicKeyFromPrivate(privateKey),
    member: linked.who.token.member === true,
  };
  const shares = vault.contexts.flatMap((c) =>
    c.sealedKey
      ? [{ contextId: c.id, slug: c.slug, keyVersion: c.keyVersion, sealedKey: c.sealedKey, signature: c.signature ?? null }]
      : []
  );
  const { accepted, resign } = await checkShares(scope, shares);
  const out = new Map<number, Uint8Array>();
  for (const s of shares) out.set(s.contextId, openSealedKey(s.sealedKey, privateKey, s.contextId));
  if (!serverSigns(vault)) return out;
  try {
    for (let i = 0; i < resign.length; i += 100) {
      await linked.client.request("POST", "/api/cli/vault/signatures", { signatures: resign.slice(i, i + 100) });
    }
    markSigned(scope, accepted);
  } catch {
    // The signatures go up on the next unlock. Until then this device still takes these shares.
  }
  return out;
}

/**
 * First key of an open context. Another client may win the race: then use theirs.
 * The server takes it only with the answer to a challenge sealed to our public
 * key, so a token without the Vault password cannot choose a context's key.
 */
async function initContextKey(linked: Linked, ctx: VaultContext, privateKey: Uint8Array): Promise<VaultInfo> {
  const fresh = await fetchVault(linked);
  const publicKey = publicKeyFromPrivate(privateKey);
  if (fresh.publicKey !== publicKey) throw new VaultKeyMismatch();
  if (!fresh.keyProof) throw new Error("This getmyenv server is too old for this CLI. Ask its owner to update it.");
  assertServerSigns(fresh);
  const keyVersion = fresh.contexts.find((c) => c.id === ctx.id)?.keyVersion ?? ctx.keyVersion;
  const answer = openKeyProof(fresh.keyProof.challenge, privateKey);
  const key = generateContextKey();
  try {
    const sealedKey = sealContextKey(key, publicKey, ctx.id);
    const signature = signShare(privateKey, { contextId: ctx.id, keyVersion, recipientPublicKey: publicKey, sealedKey });
    await linked.client.request("POST", "/api/cli/vault", {
      publicKey,
      shares: [{ contextId: ctx.id, sealedKey, signature }],
      proof: { ticket: fresh.keyProof.ticket, answer: bytesToBase64(answer) },
    });
  } catch (err) {
    if (!(err instanceof ApiError && err.status === 409)) throw err;
  } finally {
    wipe(key, answer);
  }
  return fetchVault(linked);
}

/**
 * The holder's private key. Creates the keys on first use when allowed:
 * a new Vault password for an account, the claim.json passphrase for a guest.
 */
async function holderPrivateKey(
  linked: Linked,
  vault: VaultInfo,
  opts: KeyOpts
): Promise<Uint8Array> {
  const isGuest = vault.holder === "guest";
  if (!vault.publicKey || !vault.wrappedPrivateKey) {
    if (!opts.create) {
      throw new Error("No Vault password yet. Set it in the dashboard, or set a value: npx getmyenv set KEY");
    }
    const created = isGuest ? await createGuestKeys() : await createAccountKeys();
    try {
      await linked.client.request("POST", "/api/cli/vault", { keys: created.keys });
    } catch (err) {
      wipe(created.privateKey);
      throw err;
    }
    vault.publicKey = created.publicKey;
    vault.wrappedPrivateKey = created.keys.wrappedPrivateKey;
    return created.privateKey;
  }

  const interactive = process.stdin.isTTY && !isGuest;
  const maxAttempts = interactive ? 3 : 1;
  for (let attempt = 1; ; attempt++) {
    const password = await resolveVaultPassword({ isGuest });
    let privateKey: Uint8Array;
    try {
      privateKey = await unwrapPrivateKey(password, vault.wrappedPrivateKey);
    } catch {
      if (isGuest) {
        throw new Error("Could not unlock with the claim.json passphrase. Check .getmyenv/claim.json against the passphrase shown at creation.");
      }
      if (attempt < maxAttempts) {
        console.error(pc.red("Wrong Vault password. Try again.\n"));
        continue;
      }
      throw new VaultUnlockFailed();
    }
    return verifiedPrivateKey(vault, privateKey);
  }
}

/**
 * New context keys are sealed to vault.publicKey. Make sure it is the key our
 * private key makes, so a changed server row cannot redirect them.
 */
function verifiedPrivateKey(vault: VaultInfo, privateKey: Uint8Array): Uint8Array {
  const derived = publicKeyFromPrivate(privateKey);
  if (derived !== vault.publicKey) {
    wipe(privateKey);
    throw new VaultKeyMismatch();
  }
  return privateKey;
}

/** The server's public key does not match the unlocked private key. */
export class VaultKeyMismatch extends Error {
  constructor() {
    super(FACTS.vaultKeyMismatch);
  }
}

/** Guest keys wrap with the claim.json passphrase. No recovery code. */
async function createGuestKeys(): Promise<{
  publicKey: string;
  privateKey: Uint8Array;
  keys: { publicKey: string; wrappedPrivateKey: WrappedPrivateKey };
}> {
  const created = await createUserKeys(await resolveVaultPassword({ isGuest: true, create: true }));
  return {
    publicKey: created.publicKey,
    privateKey: created.privateKey,
    keys: { publicKey: created.publicKey, wrappedPrivateKey: created.wrapped },
  };
}

/** Unlock with the Vault password and return the private key. Caller wipes it. */
export async function unlockPrivateKey(
  linked: Linked,
  opts: KeyOpts = {}
): Promise<{ vault: VaultInfo; privateKey: Uint8Array }> {
  const vault = await fetchVault(linked);
  return { vault, privateKey: await holderPrivateKey(linked, vault, opts) };
}
