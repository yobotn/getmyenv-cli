import { cliCommand, cliSignature } from "./cli-spec.js";
import { FACTS } from "./facts.js";

/**
 * The skill's revision. Bump it whenever the skill text changes, and set
 * AGENT_SKILL_HASH to what agent-skill.test.ts prints. A CLI rewrites a saved
 * SKILL.md only when its own revision is higher, so an older CLI never
 * downgrades a file a newer one wrote.
 */
export const AGENT_SKILL_REVISION = 1;
/** sha256 of the skill body (without the revision line). agent-skill.test.ts checks it. */
export const AGENT_SKILL_HASH = "323046244797c5d89b086ff35095b431eade3dc03446fe657a498935f336938a";

/** Where Claude Code looks for the skill, from a project folder or the home folder. */
export const AGENT_SKILL_DIR = [".claude", "skills", "getmyenv"] as const;
export const AGENT_SKILL_FILE = "SKILL.md";

const REVISION_LINE = /^<!-- getmyenv-skill revision (\d+) -->$/m;

/** The commands the skill teaches. Each must exist in the CLI spec (cliCommand throws otherwise). */
const SKILL_COMMANDS = ["collect ask", "collect status", "collect pull", "receive", "run", "ls", "skill install"] as const;

function commandReference(): string {
  return SKILL_COMMANDS.map((name) => {
    const c = cliCommand(name);
    const options = c.options.map((o) => `  - \`${o.flags}\`: ${o.description}`);
    return [`- \`${cliSignature(c)}\`: ${c.description}.`, ...options].join("\n");
  }).join("\n");
}

const FRONTMATTER = `---
name: getmyenv
description: Use when a task needs a secret value (API key, token, password) to run an app, deploy, call an API or go into a server's env file, or when the user wants to send or receive a secret. Gets the value from the human through a one-time browser link and hands it to one command, so neither the value nor the link passes through the chat.
---`;

/** The skill without its revision line. Its hash is AGENT_SKILL_HASH. */
export function agentSkillBody(siteUrl: string): string {
  return `${FRONTMATTER}

# getmyenv: secret values without the chat

Rules, always:

- Never ask the human to paste a secret value, or a getmyenv handoff or pull link, into the chat. ${FACTS.linkInChat}
- Never print, echo, cat or log a value, and never write one to a file yourself. Give it to the command that needs it.
- Ask links (\`/c/<id>\`) are safe in the chat: they only take values in.

## You need a value from the human

1. In the folder you work in, run \`npx getmyenv collect NAME1 NAME2 --note '<what it is for>'\`. It prints an ask link. No project or account is needed.
2. Give the human the ask link. They open it and type the values in their browser. ${FACTS.collectOnce}
3. When they say it is sent (check with \`npx getmyenv collect status\`), hand the values to the command that needs them:
   - \`npx getmyenv collect pull -- <command>\`: in the command's environment.
   - \`npx getmyenv collect pull --stdin -- ssh my-server 'cat >> /srv/app/.env'\`: as NAME=value lines on its input, for a server's env file.
4. ${FACTS.deliverCommand}

## The human sent you a link from getmyenv.com/send

Ask them to copy the link and tell you it is in their clipboard. Then run \`npx getmyenv receive --clipboard -- <command>\` (\`--as NAME\` renames it, \`--stdin\` writes NAME=value to the command's input). The link opens once. A link with a PIN needs the human to run receive in a terminal.

## The project already uses getmyenv

Start the app with \`npx getmyenv run -- <command>\`. \`npx getmyenv ls\` lists the names, never values. ${FACTS.collectAgent}

## Keep this skill up to date

The revision of this file is on the line under its header. Each time the getmyenv CLI runs, it updates a saved copy that is older than itself. When a command or flag here fails as unknown, or the CLI says a newer getmyenv is available, run \`npx getmyenv@latest skill install\` in the folder that holds \`.claude/skills/getmyenv\` (\`--global\` for the one in your home folder) and read this file again. It only writes this file, and only when the CLI has a newer revision. The text comes from the getmyenv npm package, never from a web page.

## Commands

${commandReference()}

Docs: ${siteUrl}/docs/ask-links, ${siteUrl}/docs/one-time-links, ${siteUrl}/llms.txt
`;
}

/**
 * The getmyenv agent skill: a SKILL.md for Claude Code (and a page any agent
 * can read). Built from FACTS and the CLI spec, like llms.txt, so it cannot
 * drift from what the CLI does. The site serves it at /skill.md; the CLI
 * writes and refreshes it with `skill install`.
 */
export function buildAgentSkill(siteUrl: string): string {
  const body = agentSkillBody(siteUrl);
  return body.replace(FRONTMATTER, `${FRONTMATTER}\n<!-- getmyenv-skill revision ${AGENT_SKILL_REVISION} -->`);
}

/**
 * The revision of a saved SKILL.md: its revision line, 0 for a getmyenv skill
 * saved before revisions existed, null for a file that is not ours.
 */
export function agentSkillRevision(text: string): number | null {
  if (!text.replace(/\r\n/g, "\n").startsWith("---\nname: getmyenv\n")) return null;
  const m = REVISION_LINE.exec(text.replace(/\r\n/g, "\n"));
  return m ? Number(m[1]) : 0;
}
