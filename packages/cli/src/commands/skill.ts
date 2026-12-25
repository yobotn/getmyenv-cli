import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AGENT_SKILL_DIR, AGENT_SKILL_FILE, AGENT_SKILL_REVISION, agentSkillRevision, buildAgentSkill } from "@getmyenv/shared";
import { pc, pcErr } from "../lib/colors.js";
import { PRODUCTION_API } from "../lib/api-url.js";

/** SKILL.md under a project folder or the home folder. */
export function skillPath(root: string): string {
  return path.join(root, ...AGENT_SKILL_DIR, AGENT_SKILL_FILE);
}

export function skillText(): string {
  return buildAgentSkill(PRODUCTION_API);
}

/** A regular file's text, or null. A symlink or folder is never read or written. */
function readRegularFile(file: string): string | null {
  try {
    if (!fs.lstatSync(file).isFile()) return null;
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/** Write through a temp file in the same folder, so a reader never sees half a skill. */
function writeSkill(file: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, skillText(), "utf8");
  fs.renameSync(tmp, file);
}

export type SkillState = "missing" | "current" | "newer" | "older" | "not-ours";

export function skillState(file: string): SkillState {
  if (!fs.existsSync(file)) return "missing";
  const text = readRegularFile(file);
  if (text === null) return "not-ours";
  const revision = agentSkillRevision(text);
  if (revision === null) return "not-ours";
  if (revision === AGENT_SKILL_REVISION) return "current";
  return revision > AGENT_SKILL_REVISION ? "newer" : "older";
}

/** `skill install`: write the skill, or bring a saved one to this CLI's revision. */
export async function skillInstallCommand(opts: { global?: boolean; print?: boolean }): Promise<void> {
  if (opts.print) {
    process.stdout.write(skillText());
    return;
  }
  const root = opts.global ? os.homedir() : process.cwd();
  const file = skillPath(root);
  const shown = opts.global ? path.join("~", ...AGENT_SKILL_DIR, AGENT_SKILL_FILE) : path.relative(process.cwd(), file);
  const state = skillState(file);
  if (state === "not-ours") {
    throw new Error(`${shown} is not a getmyenv skill, so it was left as it is. Move it, then run this again.`);
  }
  if (state === "newer") {
    console.log(pc.dim(`${shown} is from a newer getmyenv. Update: npx getmyenv@latest skill install`));
    return;
  }
  if (state === "current") {
    console.log(`${shown} is up to date (revision ${AGENT_SKILL_REVISION}).`);
    return;
  }
  writeSkill(file);
  console.log(`${pc.green(state === "missing" ? "Wrote" : "Updated")} ${shown} (revision ${AGENT_SKILL_REVISION}).`);
  if (state === "missing" && !opts.global) {
    console.log(pc.dim("Coding agents in this folder now get secret values through links, not the chat. Commit the file to share it."));
  }
}

/**
 * Before every command: bring a saved getmyenv skill, in this folder or the
 * home folder, up to this CLI's revision. Only a file that is ours and older.
 * Never throws; one line on stderr when it wrote.
 */
export function refreshSavedSkills(env: Record<string, string | undefined> = process.env, roots = [process.cwd(), os.homedir()]): string[] {
  if (env.GETMYENV_SKIP_SKILL_UPDATE === "1") return [];
  const updated: string[] = [];
  for (const root of new Set(roots.map((r) => path.resolve(r)))) {
    const file = skillPath(root);
    try {
      if (skillState(file) !== "older") continue;
      writeSkill(file);
      updated.push(file);
    } catch {
      /* a read-only folder: leave it */
    }
  }
  for (const file of updated) {
    console.error(pcErr.dim(`Updated the getmyenv agent skill to revision ${AGENT_SKILL_REVISION}: ${file}`));
  }
  return updated;
}
