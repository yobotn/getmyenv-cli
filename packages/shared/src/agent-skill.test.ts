import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { AGENT_SKILL_HASH, AGENT_SKILL_REVISION, agentSkillBody, agentSkillRevision, buildAgentSkill } from "./agent-skill.js";
import { CLI_COMMANDS } from "./cli-spec.js";
import { FACTS } from "./facts.js";

const SITE = "https://getmyenv.com";
const skill = buildAgentSkill(SITE);

describe("agent skill", () => {
  it("has the frontmatter Claude Code needs, then its revision", () => {
    expect(skill.startsWith("---\nname: getmyenv\ndescription: ")).toBe(true);
    expect(skill).toContain(`---\n<!-- getmyenv-skill revision ${AGENT_SKILL_REVISION} -->\n`);
  });

  it("changes text only with a new revision", () => {
    const hash = createHash("sha256").update(agentSkillBody(SITE)).digest("hex");
    expect(
      hash,
      `The skill text changed. Bump AGENT_SKILL_REVISION and set AGENT_SKILL_HASH to ${hash} in agent-skill.ts.`
    ).toBe(AGENT_SKILL_HASH);
  });

  it("reads the revision of a saved file", () => {
    expect(agentSkillRevision(skill)).toBe(AGENT_SKILL_REVISION);
    expect(agentSkillRevision(skill.replace(/\n/g, "\r\n"))).toBe(AGENT_SKILL_REVISION);
    expect(agentSkillRevision(agentSkillBody(SITE))).toBe(0);
    expect(agentSkillRevision("---\nname: other\n---\n")).toBeNull();
    expect(agentSkillRevision("# notes")).toBeNull();
  });

  it("tells the agent how to update it", () => {
    expect(skill).toContain("npx getmyenv@latest skill install");
  });

  it("carries the facts it teaches, word for word", () => {
    for (const fact of [FACTS.linkInChat, FACTS.deliverCommand, FACTS.collectOnce, FACTS.collectAgent]) {
      expect(skill).toContain(fact);
    }
  });

  it("names only commands and flags the CLI has", () => {
    const names = CLI_COMMANDS.map((c) => c.name).sort((a, b) => b.length - a.length);
    const flags = new Set(CLI_COMMANDS.flatMap((c) => c.options.flatMap((o) => o.flags.split(/[ ,]+/).filter((f) => f.startsWith("-")))));
    for (const m of skill.matchAll(/npx getmyenv(?:@latest)? ([a-z][a-z -]*)/g)) {
      const words = m[1]!.trim();
      const command = names.find((n) => words === n || words.startsWith(`${n} `));
      expect(command, `unknown command in skill: ${words}`).toBeDefined();
    }
    for (const m of skill.matchAll(/npx getmyenv(?:@latest)? [^`\n]*/g)) {
      for (const flag of m[0].match(/(?<=\s)--?[a-z][a-z-]*/g) ?? []) {
        if (flag === "--") continue;
        expect(flags.has(flag), `unknown flag in skill: ${flag}`).toBe(true);
      }
    }
    for (const m of skill.matchAll(/`(--[a-z][a-z-]*)`/g)) expect(flags.has(m[1]!), `unknown flag in skill: ${m[1]}`).toBe(true);
  });

  it("never asks for a value or a link in the chat", () => {
    expect(skill).not.toMatch(/paste (the|your) (value|key|link) (here|in the chat)/i);
  });
});
