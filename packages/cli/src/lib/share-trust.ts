import fs from "node:fs";
import path from "node:path";
import {
  judgeShare,
  sealedKeyHash,
  signingKeyFingerprint,
  signingPublicKey,
  signShare,
  type KeySignature,
  type SealedKey,
} from "@getmyenv/crypto";
import { FACTS } from "@getmyenv/shared";
import { pcErr as pc } from "./colors.js";
import { getConfigDir, promptConfirm } from "./fs.js";
import { restrictToOwner } from "./private-file.js";

/**
 * Which signers this OS user accepts for context key shares (format 3), per
 * server, project and holder key, in the config folder:
 * - owners: project owner signing keys accepted here. The first one a member
 *   sees is taken on first use; any other only after a yes in a terminal.
 * - signed: contexts seen with a signed share. From then on an unsigned share
 *   for that context is refused, so a server cannot fall back to the old format.
 * A holder's own signing key is always accepted and needs no entry.
 */

type Entry = { owners: string[]; signed: number[] };
type Store = { version: 1; holders: Record<string, Entry> };

function storePath(): string {
  return path.join(getConfigDir(), "signers.json");
}

function readStore(): Store {
  try {
    const raw = JSON.parse(fs.readFileSync(storePath(), "utf8")) as Partial<Store>;
    if (raw.version === 1 && raw.holders && typeof raw.holders === "object") return raw as Store;
  } catch {
    // Missing or unreadable: nothing accepted yet.
  }
  return { version: 1, holders: {} };
}

function writeStore(store: Store): void {
  const file = storePath();
  fs.writeFileSync(file, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600 });
  restrictToOwner(file);
}

function holderId(apiUrl: string, projectId: string | number, holderPublicKey: string): string {
  let origin = apiUrl;
  try {
    origin = new URL(apiUrl).origin;
  } catch {
    // Keep the string as given.
  }
  return `${origin}#${projectId}#${holderPublicKey}`;
}

export type ShareToOpen = {
  contextId: number;
  slug: string;
  keyVersion: number;
  sealedKey: SealedKey;
  signature: KeySignature | null;
};

export type TrustScope = {
  apiUrl: string;
  projectId: string | number;
  /** The holder's X25519 private key: its signing key is derived from it. */
  privateKey: Uint8Array;
  /** The holder's X25519 public key, the recipient of every share. */
  publicKey: string;
  /** A project member: the first owner key seen is taken on first use. */
  member: boolean;
};

export type TrustResult = {
  /** Contexts whose share passed. */
  accepted: Set<number>;
  /** Signatures to upload: accepted shares that are unsigned or not signed by this holder yet. */
  resign: Array<{ contextId: number; sealedKeyHash: string; signature: KeySignature }>;
};

async function acceptNewOwner(
  scope: TrustScope,
  entry: Entry,
  signer: string,
  slug: string
): Promise<boolean> {
  const fp = signingKeyFingerprint(signer);
  if (scope.member && entry.owners.length === 0) {
    console.error(pc.dim(`Project owner's signing key, taken on first use: ${fp}\n`));
    return true;
  }
  if (!process.stdin.isTTY) return false;
  console.error(pc.yellow(`\n${FACTS.shareSignerUnknown}`));
  console.error(`Context: ${slug}`);
  for (const known of entry.owners) console.error(`Accepted so far: ${signingKeyFingerprint(known)}`);
  console.error(`New signer:      ${fp}\n`);
  return promptConfirm("Accept this signing key for this project?", { defaultYes: false });
}

/**
 * Check every share before it is opened. Own signing key: accepted. An owner
 * key accepted before: accepted. Another key: first use for a member, or a yes
 * in a terminal. A signature that does not verify, or an unsigned share for a
 * context seen signed: refused. Accepted shares not signed by this holder are
 * signed here, for the caller to upload.
 */
export async function checkShares(scope: TrustScope, shares: ShareToOpen[]): Promise<TrustResult> {
  const store = readStore();
  const id = holderId(scope.apiUrl, scope.projectId, scope.publicKey);
  const entry: Entry = store.holders[id] ?? { owners: [], signed: [] };
  const own = signingPublicKey(scope.privateKey);
  const accepted = new Set<number>();
  const resign: TrustResult["resign"] = [];
  let changed = false;

  for (const s of shares) {
    const fields = {
      contextId: s.contextId,
      keyVersion: s.keyVersion,
      recipientPublicKey: scope.publicKey,
      sealedKey: s.sealedKey,
    };
    const v = judgeShare(fields, s.signature, [own, ...entry.owners]);
    if (v.verdict === "invalid") throw new Error(FACTS.shareSignatureInvalid);
    if (v.verdict === "unsigned" && entry.signed.includes(s.contextId)) {
      throw new Error(`${s.slug}: ${FACTS.shareUnsigned}`);
    }
    if (v.verdict === "untrusted") {
      if (!(await acceptNewOwner(scope, entry, v.signer, s.slug))) {
        throw new Error(`${s.slug}: ${FACTS.shareSignerUnknown} Signer: ${signingKeyFingerprint(v.signer)}`);
      }
      entry.owners.push(v.signer);
      changed = true;
    }
    accepted.add(s.contextId);
    if (v.verdict === "unsigned" || ("signer" in v && v.signer !== own)) {
      resign.push({
        contextId: s.contextId,
        sealedKeyHash: sealedKeyHash(s.sealedKey),
        signature: signShare(scope.privateKey, fields),
      });
    }
  }
  if (changed) {
    store.holders[id] = entry;
    writeStore(store);
  }
  return { accepted, resign };
}

/** After the signatures are stored (or the shares were signed already): refuse unsigned shares for these contexts from now on. */
export function markSigned(scope: Pick<TrustScope, "apiUrl" | "projectId" | "publicKey">, contextIds: Iterable<number>): void {
  const store = readStore();
  const id = holderId(scope.apiUrl, scope.projectId, scope.publicKey);
  const entry: Entry = store.holders[id] ?? { owners: [], signed: [] };
  const before = entry.signed.length;
  entry.signed = [...new Set([...entry.signed, ...contextIds])].sort((a, b) => a - b);
  if (entry.signed.length === before && store.holders[id]) return;
  store.holders[id] = entry;
  writeStore(store);
}
