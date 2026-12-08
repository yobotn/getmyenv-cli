import fs from "node:fs";
import path from "node:path";
import { COLLECT_ID_RE, isValidContextSlug, isValidVariableName } from "@getmyenv/shared";
import { assertFileTarget, ensureGitignoreHasEnv, getLocalDir, readJsonFile } from "./fs.js";
import { restrictToOwner } from "./private-file.js";
import { assertLocalFileNotCommitted } from "./credentials.js";

/**
 * `.getmyenv/collect.json`, gitignored: the private key of each open collect
 * link, and what it asked for. The server never has these keys. Only the
 * names recorded here are stored on pull, whatever the server sends.
 */
export type CollectEntry = {
  /** X25519 private key, base64url. Opens the values sent through the link. */
  privateKey: string;
  /** The server the link points to. Pull only talks to the same one. */
  apiOrigin: string;
  /** Empty for a link made without a project. */
  projectId: string;
  /** Context slug the values go to. Empty for a link made without a project. */
  context: string;
  /** Only for a link made without a project: proves to the server this folder made it. */
  pullSecret?: string;
  names: string[];
  expiresAt: string;
  createdAt: string;
};

type CollectFile = { version: 1; requests: Record<string, CollectEntry> };

export const COLLECT_FILE_INVALID =
  ".getmyenv/collect.json is not valid. It holds the keys of open collect links, so it was not changed. Fix it or move it, then run again.";

export function collectFilePath(cwd = process.cwd()): string {
  return path.join(getLocalDir(cwd), "collect.json");
}

function validEntry(e: unknown): e is CollectEntry {
  if (!e || typeof e !== "object") return false;
  const o = e as Record<string, unknown>;
  const withoutProject = o.pullSecret !== undefined;
  if (withoutProject && (typeof o.pullSecret !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(o.pullSecret))) return false;
  return (
    typeof o.privateKey === "string" &&
    /^[A-Za-z0-9_-]{43}$/.test(o.privateKey) &&
    typeof o.apiOrigin === "string" &&
    typeof o.projectId === "string" &&
    typeof o.context === "string" &&
    (withoutProject ? o.projectId === "" && o.context === "" : isValidContextSlug(o.context)) &&
    Array.isArray(o.names) &&
    o.names.length > 0 &&
    o.names.every((n) => typeof n === "string" && isValidVariableName(n)) &&
    typeof o.expiresAt === "string" &&
    typeof o.createdAt === "string"
  );
}

/** Every saved request by id. Throws COLLECT_FILE_INVALID on a broken file: never read as empty. */
export function readCollectEntries(cwd = process.cwd()): Record<string, CollectEntry> {
  assertLocalFileNotCommitted(collectFilePath(cwd), "collect.json", cwd);
  const raw = readJsonFile(collectFilePath(cwd), COLLECT_FILE_INVALID);
  if (raw === null) return {};
  if (!raw || typeof raw !== "object") throw new Error(COLLECT_FILE_INVALID);
  const requests = (raw as { requests?: unknown }).requests;
  if (!requests || typeof requests !== "object" || Array.isArray(requests)) throw new Error(COLLECT_FILE_INVALID);
  const out: Record<string, CollectEntry> = {};
  for (const [id, entry] of Object.entries(requests as Record<string, unknown>)) {
    if (!COLLECT_ID_RE.test(id) || !validEntry(entry)) throw new Error(COLLECT_FILE_INVALID);
    out[id] = entry;
  }
  return out;
}

/** Write every entry back. Owner-only, never through a symlink. Deletes the file when empty. */
function writeCollectEntries(entries: Record<string, CollectEntry>, cwd = process.cwd()): void {
  const file = collectFilePath(cwd);
  if (Object.keys(entries).length === 0) {
    if (assertFileTarget(file)) fs.unlinkSync(file);
    return;
  }
  // Projects linked before collect existed have no line for collect.json yet.
  ensureGitignoreHasEnv(cwd);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const stat = assertFileTarget(file);
  const payload: CollectFile = { version: 1, requests: entries };
  fs.writeFileSync(file, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600, flag: stat ? "w" : "wx" });
  restrictToOwner(file);
}

export function saveCollectEntry(id: string, entry: CollectEntry, cwd = process.cwd()): void {
  const entries = readCollectEntries(cwd);
  entries[id] = entry;
  writeCollectEntries(entries, cwd);
}

export function removeCollectEntries(ids: string[], cwd = process.cwd()): void {
  if (ids.length === 0) return;
  const entries = readCollectEntries(cwd);
  for (const id of ids) delete entries[id];
  writeCollectEntries(entries, cwd);
}
