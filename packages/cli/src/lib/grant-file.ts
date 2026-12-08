import fs from "node:fs";
import path from "node:path";
import { AGENT_GRANT_ID_RE, isValidContextSlug, isValidVariableName } from "@getmyenv/shared";
import { assertFileTarget, ensureGitignoreHasEnv, getLocalDir, readJsonFile } from "./fs.js";
import { restrictToOwner } from "./private-file.js";
import { assertLocalFileNotCommitted } from "./credentials.js";

/**
 * `.getmyenv/grant.json`, gitignored: the key of each agent grant made in this
 * folder. The server stores only ciphertext sealed with it and never has the
 * key. run without a terminal uses it while the grant lasts.
 */
export type GrantEntry = {
  /** 32 random bytes, base64url. Opens the granted values. */
  key: string;
  /** The server the grant lives on. run only talks to the same one. */
  apiOrigin: string;
  projectId: string;
  /** Context slug the values come from. */
  context: string;
  names: string[];
  expiresAt: string;
  createdAt: string;
};

type GrantFile = { version: 1; grants: Record<string, GrantEntry> };

export const GRANT_FILE_INVALID =
  ".getmyenv/grant.json is not valid. It holds the keys of agent grants, so it was not changed. Fix it or move it, then run again.";

export function grantFilePath(cwd = process.cwd()): string {
  return path.join(getLocalDir(cwd), "grant.json");
}

function validEntry(e: unknown): e is GrantEntry {
  if (!e || typeof e !== "object") return false;
  const o = e as Record<string, unknown>;
  return (
    typeof o.key === "string" &&
    /^[A-Za-z0-9_-]{43}$/.test(o.key) &&
    typeof o.apiOrigin === "string" &&
    typeof o.projectId === "string" &&
    typeof o.context === "string" &&
    isValidContextSlug(o.context) &&
    Array.isArray(o.names) &&
    o.names.length > 0 &&
    o.names.every((n) => typeof n === "string" && isValidVariableName(n)) &&
    typeof o.expiresAt === "string" &&
    typeof o.createdAt === "string"
  );
}

/** Every saved grant by id. Throws GRANT_FILE_INVALID on a broken file: never read as empty. */
export function readGrantEntries(cwd = process.cwd()): Record<string, GrantEntry> {
  assertLocalFileNotCommitted(grantFilePath(cwd), "grant.json", cwd);
  const raw = readJsonFile(grantFilePath(cwd), GRANT_FILE_INVALID);
  if (raw === null) return {};
  if (!raw || typeof raw !== "object") throw new Error(GRANT_FILE_INVALID);
  const grants = (raw as { grants?: unknown }).grants;
  if (!grants || typeof grants !== "object" || Array.isArray(grants)) throw new Error(GRANT_FILE_INVALID);
  const out: Record<string, GrantEntry> = {};
  for (const [id, entry] of Object.entries(grants as Record<string, unknown>)) {
    if (!AGENT_GRANT_ID_RE.test(id) || !validEntry(entry)) throw new Error(GRANT_FILE_INVALID);
    out[id] = entry;
  }
  return out;
}

/**
 * Grants in this folder that have not expired by the local clock. A broken
 * file counts as an active grant, so the guards stay on until it is fixed.
 */
export function activeGrantEntries(now = Date.now(), cwd = process.cwd()): Array<[string, GrantEntry]> | "invalid" {
  let entries: Record<string, GrantEntry>;
  try {
    entries = readGrantEntries(cwd);
  } catch {
    return "invalid";
  }
  return Object.entries(entries).filter(([, e]) => new Date(e.expiresAt).getTime() > now);
}

/** Write every entry back. Owner-only, never through a symlink. Deletes the file when empty. */
function writeGrantEntries(entries: Record<string, GrantEntry>, cwd = process.cwd()): void {
  const file = grantFilePath(cwd);
  if (Object.keys(entries).length === 0) {
    if (assertFileTarget(file)) fs.unlinkSync(file);
    return;
  }
  // Projects linked before grant existed have no line for grant.json yet.
  ensureGitignoreHasEnv(cwd);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const stat = assertFileTarget(file);
  const payload: GrantFile = { version: 1, grants: entries };
  fs.writeFileSync(file, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600, flag: stat ? "w" : "wx" });
  restrictToOwner(file);
}

export function saveGrantEntry(id: string, entry: GrantEntry, cwd = process.cwd()): void {
  const entries = readGrantEntries(cwd);
  entries[id] = entry;
  writeGrantEntries(entries, cwd);
}

export function removeGrantEntries(ids: string[], cwd = process.cwd()): void {
  if (ids.length === 0) return;
  const entries = readGrantEntries(cwd);
  let changed = false;
  for (const id of ids) {
    if (id in entries) {
      delete entries[id];
      changed = true;
    }
  }
  if (changed) writeGrantEntries(entries, cwd);
}
