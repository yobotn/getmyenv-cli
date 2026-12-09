import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getConfigDir, promptConfirm } from "./fs.js";
import { restrictToOwner } from "./private-file.js";

/**
 * Guest projects this OS user created or accepted on this machine, by a hash
 * of their claim code. A guest folder's claim.json holds the key that opens
 * its values. One that arrives with a download or a template was made by
 * someone else, who also holds that key: values set here would be theirs.
 */
function storePath(): string {
  return path.join(getConfigDir(), "guests.json");
}

function claimId(claimCode: string): string {
  return createHash("sha256").update(`getmyenv:guest:${claimCode}`).digest("hex");
}

function readKnown(): Set<string> {
  try {
    const raw = JSON.parse(fs.readFileSync(storePath(), "utf8")) as { guests?: unknown };
    return new Set(Array.isArray(raw.guests) ? raw.guests.filter((g): g is string => typeof g === "string") : []);
  } catch {
    return new Set();
  }
}

/** Remember a guest project made or accepted here. */
export function rememberGuest(claimCode: string): void {
  const known = readKnown();
  known.add(claimId(claimCode));
  const file = storePath();
  fs.writeFileSync(file, `${JSON.stringify({ version: 1, guests: [...known] }, null, 2)}\n`, { mode: 0o600 });
  restrictToOwner(file);
}

export function isKnownGuest(claimCode: string): boolean {
  return readKnown().has(claimId(claimCode));
}

export const UNKNOWN_GUEST = [
  "This folder's guest project was not created on this machine. Its .getmyenv/claim.json came with the folder,",
  "so whoever made it can open every value stored in it, and its values may not be yours.",
  "If you made it on another machine, confirm once in your own terminal: npx getmyenv run -- node -v",
  "Otherwise start your own: npx getmyenv unlink, then npx getmyenv guest",
].join("\n");

/**
 * Use a guest passphrase only for a guest project known here. In a terminal,
 * ask once and remember the answer. Without one (an agent), refuse.
 */
export async function assertKnownGuest(claimCode: string, projectName: string): Promise<void> {
  if (isKnownGuest(claimCode)) return;
  if (!process.stdin.isTTY) throw new Error(UNKNOWN_GUEST);
  console.error(UNKNOWN_GUEST.split("\n").slice(0, 2).join("\n"));
  const ok = await promptConfirm(`Did you create the guest project ${projectName} yourself?`, { defaultYes: false });
  if (!ok) throw new Error("Not used. Start your own: npx getmyenv unlink, then npx getmyenv guest");
  rememberGuest(claimCode);
}
