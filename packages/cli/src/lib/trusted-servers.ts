import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getConfigDir } from "./fs.js";
import { restrictToOwner } from "./private-file.js";

/**
 * Servers other than getmyenv.com that this OS user confirmed for a folder.
 * A token.json that names another server may have come with the folder: its
 * values and Vault unlocks would go there. Each folder and server pair is
 * confirmed once in a terminal and remembered here, by hash.
 */
function storePath(): string {
  return path.join(getConfigDir(), "servers.json");
}

function realFolder(root: string): string {
  try {
    return fs.realpathSync.native(root);
  } catch {
    return path.resolve(root);
  }
}

function pairId(root: string, apiUrl: string): string {
  const folder = realFolder(root);
  const key = process.platform === "win32" ? folder.toLowerCase() : folder;
  return createHash("sha256").update(`getmyenv:server:${key}\n${apiUrl.trim().replace(/\/$/, "")}`).digest("hex");
}

function readKnown(): Set<string> {
  try {
    const raw = JSON.parse(fs.readFileSync(storePath(), "utf8")) as { servers?: unknown };
    return new Set(Array.isArray(raw.servers) ? raw.servers.filter((s): s is string => typeof s === "string") : []);
  } catch {
    return new Set();
  }
}

export function isTrustedServer(root: string, apiUrl: string): boolean {
  return readKnown().has(pairId(root, apiUrl));
}

export function rememberServer(root: string, apiUrl: string): void {
  const known = readKnown();
  const id = pairId(root, apiUrl);
  if (known.has(id)) return;
  known.add(id);
  const file = storePath();
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error(`${file} is not a regular file. Refusing to write through it.`);
  fs.writeFileSync(file, `${JSON.stringify({ version: 1, servers: [...known] }, null, 2)}\n`, { mode: 0o600 });
  restrictToOwner(file);
}

export function untrustedServerMessage(apiUrl: string): string {
  return [
    `This folder's .getmyenv/token.json sends everything to ${apiUrl}, not getmyenv.com, and this machine has not confirmed that server.`,
    "If you set it up, confirm it once in your own terminal: npx getmyenv status",
    "If you did not, remove it: npx getmyenv unlink --local",
  ].join("\n");
}
