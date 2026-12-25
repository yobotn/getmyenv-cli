import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AGENT_SKILL_REVISION, agentSkillBody } from "@getmyenv/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { refreshSavedSkills, skillPath, skillState, skillText } from "./skill.js";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "gme-skill-"));
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

function save(text: string): string {
  const file = skillPath(dir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

describe("saved skill refresh", () => {
  it("updates a copy saved before revisions existed", () => {
    const file = save(agentSkillBody("https://getmyenv.com"));
    expect(skillState(file)).toBe("older");
    expect(refreshSavedSkills({}, [dir])).toEqual([file]);
    expect(fs.readFileSync(file, "utf8")).toBe(skillText());
    expect(skillState(file)).toBe("current");
  });

  it("updates an older revision", () => {
    const file = save(skillText().replace(`revision ${AGENT_SKILL_REVISION} -->`, "revision 0 -->"));
    expect(refreshSavedSkills({}, [dir])).toEqual([file]);
  });

  it("leaves a current, newer, foreign or missing file alone", () => {
    expect(refreshSavedSkills({}, [dir])).toEqual([]);
    expect(fs.existsSync(skillPath(dir))).toBe(false);
    const file = save(skillText());
    expect(refreshSavedSkills({}, [dir])).toEqual([]);
    save(skillText().replace(`revision ${AGENT_SKILL_REVISION} -->`, `revision ${AGENT_SKILL_REVISION + 1} -->`));
    expect(refreshSavedSkills({}, [dir])).toEqual([]);
    save("---\nname: my-own\n---\nmine");
    expect(refreshSavedSkills({}, [dir])).toEqual([]);
    expect(fs.readFileSync(file, "utf8")).toBe("---\nname: my-own\n---\nmine");
  });

  it("does nothing with GETMYENV_SKIP_SKILL_UPDATE=1", () => {
    const file = save(agentSkillBody("https://getmyenv.com"));
    expect(refreshSavedSkills({ GETMYENV_SKIP_SKILL_UPDATE: "1" }, [dir])).toEqual([]);
    expect(skillState(file)).toBe("older");
  });
});
