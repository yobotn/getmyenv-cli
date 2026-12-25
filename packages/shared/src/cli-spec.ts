import { AGENT_GRANT_DEFAULT_DURATION, HANDOFF_DEFAULT_EXPIRY, HANDOFF_PIN_DIGITS, HANDOFF_PIN_MAX_ATTEMPTS } from "./constants.js";
import {
  AGENT_GRANT_DURATION_LIST,
  AGENT_GRANT_KEEP_WORDS,
  AGENT_GRANT_MAX_NAMES,
  COLLECT_MAX_NAMES,
  COLLECT_NOTE_MAX,
  COLLECT_PULL_DURATION,
  FACTS,
  HANDOFF_EXPIRY_LIST,
  HANDOFF_KEEP_DURATION,
} from "./facts.js";

/**
 * Every CLI command, argument, flag and environment variable. The CLI builds
 * its commander program from this, and the docs, llms.txt and README help
 * blocks are generated from it. Change a command here first.
 */

export type CliOption = {
  /** Commander flags, e.g. "-c, --context <slug>". */
  flags: string;
  description: string;
  defaultValue?: string;
};

export type CliArgument = {
  /** "<name>", "[name]", "<names...>". */
  name: string;
  description?: string;
};

export type CliCommand = {
  /** Space separated for subcommands: "context create". */
  name: string;
  description: string;
  args: CliArgument[];
  options: CliOption[];
  /** Overrides the usage line in --help. */
  usage?: string;
  examples?: string[];
  /** The default subcommand of its parent. */
  isDefault?: boolean;
};

export const CLI_CONTEXT_OPTION: CliOption = {
  flags: "-c, --context <slug>",
  description: "Context to use (default: the server token's context, then project.json, then development)",
};

/** `receive --clipboard`: the link reaches the CLI without a chat or a command line. */
const DELIVER_CLIPBOARD_OPTION: CliOption = {
  flags: "--clipboard",
  description: "Read the link from the clipboard. Copy it, then run this: the link never goes through a chat, a command line or shell history",
};

/** Options for giving values to a command after --, shared by receive and collect pull. */
const DELIVER_OPTIONS: CliOption[] = [
  {
    flags: "--stdin",
    description:
      "With a command after --: also write NAME=value lines to its input, for example to add them to an env file on a server",
  },
  {
    flags: "--no-mask",
    description: "With a command after --: show values in its output. By default, output that goes to a pipe or a file hides them",
  },
  {
    flags: "--allow-unsafe-env",
    description: "With a command after --: pass names like NODE_OPTIONS or PATH, which change how programs start",
  },
];

export const CLI_API_OPTION: CliOption = { flags: "--api-url <url>", description: "API base URL" };

export const CLI_YES_OPTION: CliOption = { flags: "--yes", description: "Do not ask for confirmation" };

/** The MCP client config for `npx getmyenv mcp`, as one line of JSON. */
export const CLI_MCP_CLIENT_CONFIG = JSON.stringify({
  mcpServers: { getmyenv: { command: "npx", args: ["-y", "getmyenv", "mcp"] } },
});

/** One-line installs of the local MCP server, per coding agent. The homepage and docs show these. */
export const CLI_MCP_INSTALL = {
  claudeCode: "claude mcp add getmyenv -- npx -y getmyenv mcp",
  codex: "codex mcp add getmyenv -- npx -y getmyenv mcp",
} as const;

/** The tools `npx getmyenv mcp` offers, in tools/list order. Docs list them from here. */
export const CLI_MCP_TOOLS = [
  "status",
  "list_contexts",
  "declare_variables",
  "create_guest_project",
  "create_context",
  "explain_run",
  "request_values",
  "ask_human_for_values",
] as const;

export type CliMcpTool = (typeof CLI_MCP_TOOLS)[number];

/** One line per local MCP tool, for the docs and README. Typed by tool, so a new tool needs a line. */
export const CLI_MCP_TOOL_SUMMARIES: Record<CliMcpTool, string> = {
  status: "The linked project, its contexts and which variables have a value. Names only.",
  list_contexts: "The contexts of the project.",
  declare_variables: "Add the names the app needs, without values.",
  create_guest_project: "Start a project without an account. The human claims it later with npx getmyenv claim.",
  create_context: "Add a context, like staging, optionally copying the values of an open context.",
  explain_run: "What run would pass to the app: each name and where its value comes from. Names only.",
  request_values: "Opens a one-time page in the human's browser on this machine to type values. Encrypted here, never through the agent.",
  ask_human_for_values: "Tells the human which names are missing and the command to type them.",
};

export const CLI_DESCRIPTION = "Hand off keys, not .env files.";

/** On the root and on every command. */
export const CLI_GLOBAL_OPTIONS: CliOption[] = [
  { flags: "-V, --version", description: "Print the version" },
  CLI_API_OPTION,
  { flags: "-h, --help", description: "Show help" },
];

export const CLI_COMMANDS: CliCommand[] = [
  {
    name: "start",
    description: "Set up this folder (same as bare npx getmyenv). Status when already linked.",
    args: [],
    options: [{ flags: "--template <id>", description: "Add a template's variables and ask for their values (id or link)" }],
  },
  {
    name: "run",
    description: "Run a command with a context's variables in its environment",
    usage: "[context] [options] -- <command...>",
    args: [{ name: "[context]", description: "Context slug (same as -c)" }],
    options: [
      CLI_CONTEXT_OPTION,
      { flags: "--explain", description: "List each variable and where its value comes from (names only)" },
      { flags: "--keep-existing", description: "Keep variables already set in the parent environment" },
      { flags: "--allow-missing", description: "Run even when some variables have no value in this context" },
      {
        flags: "--allow-unsafe-env",
        description:
          "Run even when the context sets NODE_OPTIONS, PATH, LD_PRELOAD, GIT_*, *_PROXY or similar. The list is best effort",
      },
      {
        flags: "--no-mask",
        description:
          "Show values in the app's output. By default, when output goes to a pipe or a file (an AI agent, CI), values from getmyenv are replaced with [getmyenv: NAME]",
      },
    ],
    examples: [
      "npx getmyenv run -- npm run dev",
      "npx getmyenv run staging -- node server.js",
      "npx getmyenv run staging --explain -- npm start",
      "npx getmyenv run --explain staging",
      "GETMYENV_TOKEN=<server token> npx getmyenv run production -- node server.js",
    ],
  },
  {
    name: "status",
    description: "Show project, token, contexts and the run command",
    args: [],
    options: [],
  },
  {
    name: "context",
    description: "List, create or pick contexts",
    args: [],
    options: [],
  },
  {
    name: "context list",
    description: "List contexts (* marks this folder's default)",
    args: [],
    options: [],
    isDefault: true,
  },
  {
    name: "context create",
    description: 'Create an open context, e.g. context create "Customer Acme"',
    args: [{ name: "<name>" }],
    options: [
      { flags: "--from <slug>", description: "Copy values from an open context" },
      { flags: "--use", description: "Make it this folder's default" },
    ],
  },
  {
    name: "context use",
    description: "Set this folder's default context (saved in project.json)",
    args: [{ name: "<slug>" }],
    options: [],
  },
  {
    name: "set",
    description: "Set values: set KEY=VALUE, set KEY to be prompted, or set --missing",
    args: [{ name: "[pairs...]", description: "KEY, KEY=VALUE, or KEY= to declare a name with no value" }],
    options: [
      CLI_CONTEXT_OPTION,
      { flags: "--expires <date>", description: "Expiry date, e.g. 2026-12-31, or never" },
      { flags: "--stdin", description: "Read the value of one KEY from stdin (keeps it out of argv)" },
      { flags: "--missing", description: "Ask (hidden) for every variable with no value in the context" },
    ],
    examples: [
      "npx getmyenv set API_KEY",
      "npx getmyenv set LOG_LEVEL=debug",
      "npx getmyenv set STRIPE_SECRET_KEY= DATABASE_URL=",
      "npx getmyenv set --missing",
    ],
  },
  {
    name: "unset",
    description: "Remove values from a context",
    args: [{ name: "<names...>", description: "Variable names" }],
    options: [CLI_CONTEXT_OPTION, { flags: "--all", description: "Delete the variable from every context" }],
  },
  {
    name: "ls",
    description: "Variable names by context with status (never values)",
    args: [],
    options: [CLI_CONTEXT_OPTION],
  },
  {
    name: "import",
    description: "Encrypt a .env file and upload it (.env.<slug> goes to that context)",
    args: [{ name: "[file]", description: "Env file (default: .env files in this folder)" }],
    options: [
      CLI_CONTEXT_OPTION,
      { flags: "--prune", description: "Unset values in the context that are not in the file" },
      { flags: "--dry-run", description: "Show what would change without uploading" },
      CLI_YES_OPTION,
    ],
  },
  {
    name: "export",
    description: "Write a context to a plaintext .env file, for tools that need one",
    args: [],
    options: [
      CLI_CONTEXT_OPTION,
      { flags: "-o, --output <file>", description: "Output file", defaultValue: ".env" },
      { flags: "--stdout", description: "Write to stdout instead of a file" },
      { flags: "--yes", description: "Change an existing file without asking" },
    ],
  },
  {
    name: "push",
    description:
      "Copy a context to Vercel, Netlify or Cloudflare Workers with your platform token (VERCEL_TOKEN, NETLIFY_AUTH_TOKEN, CLOUDFLARE_API_TOKEN or your wrangler login)",
    args: [{ name: "<provider>", description: "vercel, netlify or cloudflare" }],
    options: [
      CLI_CONTEXT_OPTION,
      { flags: "--project <id>", description: "Vercel project id or name (default: .vercel/project.json)" },
      { flags: "--team <id>", description: "Vercel team id (default: .vercel/project.json)" },
      { flags: "--site <id>", description: "Netlify site id (default: .netlify/state.json)" },
      {
        flags: "--target <env>",
        description:
          "Vercel: production (default), preview or development. Netlify: production (default), deploy-preview, branch-deploy or dev",
      },
      {
        flags: "--env <name>",
        description:
          'Cloudflare: Wrangler environment, as in wrangler deploy --env (default: the one named like the context). --env= is the top-level Worker',
      },
      {
        flags: "--config <file>",
        description: "Cloudflare: Wrangler config (default: wrangler.json, wrangler.jsonc or wrangler.toml here or above)",
      },
      {
        flags: "--token-from <context>",
        description:
          "Read the platform token (VERCEL_TOKEN, NETLIFY_AUTH_TOKEN or CLOUDFLARE_API_TOKEN) from this getmyenv context instead of the environment, so it never sits in a file",
      },
      { flags: "--prune", description: "Also remove variables from this target that are not in the context" },
      { flags: "--dry-run", description: "Show what would change (names and types only) without writing" },
      CLI_YES_OPTION,
    ],
    examples: [
      "npx getmyenv push vercel -c production --dry-run",
      "VERCEL_TOKEN=<token> npx getmyenv push vercel -c production",
      "npx getmyenv push cloudflare -c production --token-from deploy",
      "NETLIFY_AUTH_TOKEN=<token> npx getmyenv push netlify -c production",
      "npx getmyenv push cloudflare -c staging --env staging",
      "CLOUDFLARE_API_TOKEN=<token> npx getmyenv push cloudflare -c production --env=",
    ],
  },
  {
    name: "handoff",
    description: "Send one value to another person through a one-time link, instead of chat",
    args: [],
    options: [],
  },
  {
    name: "handoff send",
    description: `Make a one-time link for one value (same as handoff NAME). ${FACTS.handoffOnce} Needs a terminal`,
    args: [{ name: "<name>", description: "Variable name. The value comes from the context, or from a hidden prompt in a folder without a project. Never from argv" }],
    options: [
      CLI_CONTEXT_OPTION,
      {
        flags: "--expires <duration>",
        description: `How long the link works: ${HANDOFF_EXPIRY_LIST}`,
        defaultValue: HANDOFF_DEFAULT_EXPIRY,
      },
      { flags: "--prompt", description: "Type the value in a hidden prompt instead of reading it from the context" },
      {
        flags: "--pin",
        description: `Also lock the link with a new random ${HANDOFF_PIN_DIGITS}-digit PIN, printed once. Send the PIN another way. ${HANDOFF_PIN_MAX_ATTEMPTS} wrong PINs delete the value`,
      },
    ],
    isDefault: true,
    examples: [
      "npx getmyenv handoff STRIPE_SECRET_KEY",
      "npx getmyenv handoff DATABASE_URL -c staging --expires 1h",
      "npx getmyenv handoff API_KEY --prompt",
      "npx getmyenv handoff STRIPE_SECRET_KEY --pin",
    ],
  },
  {
    name: "handoff status",
    description: `This project's handoff links, kept ${HANDOFF_KEEP_DURATION} after they expire: name, expiry, and whether each was opened. Names only`,
    args: [],
    options: [],
  },
  {
    name: "receive",
    description:
      "Store a value from a handoff link in this project, without printing it. With a command after --, give it to that command instead: no project, nothing stored. Opens the link, so it stops working",
    usage: "[link] [options] [-- <command...>]",
    args: [{ name: "[link]", description: "The whole link, in quotes, with the part after #. Or copy it and use --clipboard" }],
    options: [
      CLI_CONTEXT_OPTION,
      { flags: "--as <name>", description: "Use another name (default: the name it was sent with)" },
      DELIVER_CLIPBOARD_OPTION,
      ...DELIVER_OPTIONS,
    ],
    examples: [
      'npx getmyenv receive "https://getmyenv.com/h/<id>#<key>"',
      'npx getmyenv receive "<link>" --as STRIPE_KEY -c staging',
      "npx getmyenv receive --clipboard -- npm run deploy",
      "npx getmyenv receive --clipboard --stdin -- ssh my-server 'cat >> /srv/app/.env'",
    ],
  },
  {
    name: "collect",
    description: "Ask someone without an account for values through a one-time link. They type them in a browser",
    args: [],
    options: [],
  },
  {
    name: "collect ask",
    description: `Make a one-time link that asks for these names (same as collect NAME...). ${FACTS.collectOnce}`,
    args: [{ name: "<names...>", description: `Up to ${COLLECT_MAX_NAMES} variable names. Values never go in the command line` }],
    options: [
      CLI_CONTEXT_OPTION,
      {
        flags: "--expires <duration>",
        description: `How long the link takes values: ${HANDOFF_EXPIRY_LIST}`,
        defaultValue: HANDOFF_DEFAULT_EXPIRY,
      },
      { flags: "--note <text>", description: `One line shown on the page, up to ${COLLECT_NOTE_MAX} characters. Plain text` },
    ],
    isDefault: true,
    examples: [
      "npx getmyenv collect STRIPE_SECRET_KEY STRIPE_WEBHOOK_SECRET",
      "npx getmyenv collect API_KEY -c staging --expires 1h --note 'Staging key for the Acme app'",
    ],
  },
  {
    name: "collect status",
    description: `This project's collect links: names, expiry, and whether values were sent or pulled. Values wait ${COLLECT_PULL_DURATION} for collect pull. Names only`,
    args: [],
    options: [],
  },
  {
    name: "collect pull",
    description: "Store the values sent through this folder's collect links in the context each link was made for. With a pull link from the ask page, stores that link's values too. Without a project, asks first: keep them in a project (no account needed), or show each once. With a command after --, gives them to that command instead: no project, nothing stored. Never prints a value in a project, never writes a file",
    usage: "[pull link] [options] [-- <command...>]",
    args: [
      {
        name: "[pull link]",
        description: "The private pull link from the ask page in a browser. Quote it. Without it, pulls the links made in this folder",
      },
    ],
    options: [
      {
        flags: "-c, --context <slug>",
        description: "Store them in this context instead, for example when a link's context became Read-only",
      },
      ...DELIVER_OPTIONS,
    ],
    examples: [
      "npx getmyenv collect pull",
      "npx getmyenv collect pull -c staging",
      'npx getmyenv collect pull "https://getmyenv.com/c/<id>/pull#<secret>"',
      "npx getmyenv collect pull -- npm run deploy",
      "npx getmyenv collect pull --stdin -- ssh my-server 'cat >> /srv/app/.env'",
    ],
  },
  {
    name: "grant",
    description: "Let an AI agent on this machine run the app with chosen names from one context, for a fixed time",
    args: [],
    options: [],
  },
  {
    name: "grant create",
    description:
      "Let run without a terminal pass only these names (same as grant NAME...). Locks the vault on this machine first. The server logs each use. Needs a terminal",
    args: [{ name: "<names...>", description: `Up to ${AGENT_GRANT_MAX_NAMES} variable names. Values never go in the command line` }],
    options: [
      CLI_CONTEXT_OPTION,
      {
        flags: "--for <duration>",
        description: `How long the grant lasts: ${AGENT_GRANT_DURATION_LIST}`,
        defaultValue: AGENT_GRANT_DEFAULT_DURATION,
      },
    ],
    isDefault: true,
    examples: [
      "npx getmyenv grant STRIPE_SECRET_KEY DATABASE_URL -c development --for 30m",
      "Then the agent runs: npx getmyenv run -- npm test",
    ],
  },
  {
    name: "grant status",
    description: `This project's agent grants, kept ${AGENT_GRANT_KEEP_WORDS} after they end: names, context, expiry and uses. Never values`,
    args: [],
    options: [],
  },
  {
    name: "grant end",
    description: "End agent grants now, on the server, and delete their keys here. Without an id, ends every grant made in this folder",
    args: [{ name: "[id]", description: "A grant id from grant status" }],
    options: [],
    examples: ["npx getmyenv grant end"],
  },
  {
    name: "guest",
    description: `Create a guest project without an account. ${FACTS.guestShort}`,
    args: [],
    options: [{ flags: "--name <name>", description: "Project name (default: folder name)" }],
  },
  {
    name: "claim",
    description: "Claim a guest project (reads .getmyenv/claim.json, or asks for the claim code)",
    args: [],
    options: [],
  },
  {
    name: "backup",
    description: "Write an encrypted backup of open contexts",
    args: [],
    options: [{ flags: "-o, --output <file>", description: "Output file (default: <project>.getmyenv-backup)" }],
  },
  {
    name: "restore",
    description: "Restore a backup into this folder's project (open contexts with the same slug)",
    args: [{ name: "<file>" }],
    options: [{ flags: "--dry-run", description: "Check the backup and show what would be restored" }, CLI_YES_OPTION],
  },
  {
    name: "lock",
    description: "Forget every unlocked context key on this machine (OS keychain)",
    args: [],
    options: [],
  },
  {
    name: "unlink",
    description: "Revoke this folder's token and remove local .getmyenv files",
    args: [],
    options: [
      CLI_YES_OPTION,
      {
        flags: "--local",
        description: "Remove the local files without revoking the token (it keeps working until it expires)",
      },
    ],
  },
  {
    name: "mcp",
    description: "Start a local MCP server on stdio for AI agents. Names and status only, never values",
    args: [],
    options: [],
    examples: [
      "npx getmyenv mcp",
      "MCP client config:",
      `  ${CLI_MCP_CLIENT_CONFIG}`,
    ],
  },
  {
    name: "skill",
    description: "The getmyenv agent skill: teaches coding agents to get secret values without the chat",
    args: [],
    options: [],
  },
  {
    name: "skill install",
    description:
      "Write the agent skill to .claude/skills/getmyenv/SKILL.md, or update it to this CLI's revision (same as skill). Every command also updates a saved copy that is older",
    args: [],
    options: [
      { flags: "--global", description: "Use the skill folder in your home folder, for every project" },
      { flags: "--print", description: "Print the skill instead of writing it, for agents that read AGENTS.md" },
    ],
    isDefault: true,
    examples: ["npx getmyenv skill install", "npx getmyenv skill install --global", "npx getmyenv skill --print > getmyenv-skill.md"],
  },
  {
    name: "help",
    description: "Show help for a command (same as <command> --help)",
    args: [{ name: "[command]" }],
    options: [],
  },
];

export type CliEnvVar = { name: string; description: string };

export const CLI_ENV_VARS: CliEnvVar[] = [
  {
    name: "GETMYENV_TOKEN",
    description:
      "Token for CI and servers (instead of .getmyenv/token.json). A server token holds its context key. The API URL then comes from GETMYENV_API_URL, never token.json.",
  },
  { name: "GETMYENV_API_URL", description: "API base URL (https, or http://localhost)" },
  { name: "GETMYENV_CONFIG_DIR", description: "Machine identity and cache dir (default ~/.config/getmyenv)" },
  { name: "GETMYENV_SKIP_UPDATE", description: "Set to 1 to skip the update notice" },
  { name: "GETMYENV_SKIP_SKILL_UPDATE", description: "Set to 1 to leave a saved agent skill as it is" },
  { name: "GETMYENV_KEYCHAIN", description: "Set to 0 to always ask for the Vault password" },
  { name: "GETMYENV_MACHINE_LABEL", description: "Name shown for this machine in access requests" },
  {
    name: "GETMYENV_PUSH_API_URL",
    description: "Vercel, Netlify or Cloudflare API base URL, for tests (localhost or 127.0.0.1 only)",
  },
];

export function cliCommand(name: string): CliCommand {
  const found = CLI_COMMANDS.find((c) => c.name === name);
  if (!found) throw new Error(`Unknown CLI command in spec: ${name}`);
  return found;
}

/** "npx getmyenv context create <name>". */
export function cliSignature(command: CliCommand): string {
  return ["npx getmyenv", command.name, ...(command.usage ? [command.usage] : command.args.map((a) => a.name))].join(" ");
}

/** Long flag names a command accepts, including the global ones: "--context", "-c". */
export function cliFlagNames(command: CliCommand | undefined): Set<string> {
  const names = new Set<string>();
  for (const o of [...(command?.options ?? []), ...CLI_GLOBAL_OPTIONS]) {
    for (const part of o.flags.split(/[ ,]+/)) if (part.startsWith("-")) names.add(part);
  }
  return names;
}

function optionLines(options: CliOption[], indent: string): string[] {
  const width = Math.max(0, ...options.map((o) => o.flags.length)) + 2;
  return options.map((o) => {
    const def = o.defaultValue ? ` (default: ${o.defaultValue})` : "";
    return `${indent}${o.flags.padEnd(width)}${o.description}${def}`;
  });
}

/** Every command with its flags, as plain text for the docs and llms-full.txt. */
export function cliReferenceText(): string {
  const blocks = CLI_COMMANDS.filter((c) => c.name !== "context").map((c) =>
    [cliSignature(c), `  ${c.description}`, ...optionLines(c.options, "    ")].join("\n")
  );
  const global = ["Every command", ...optionLines(CLI_GLOBAL_OPTIONS, "    ")].join("\n");
  return [...blocks, global].join("\n\n");
}

/** Environment variables as plain text for the docs and llms-full.txt. */
export function cliEnvText(): string {
  return optionLines(
    CLI_ENV_VARS.map((v) => ({ flags: v.name, description: v.description })),
    ""
  ).join("\n");
}

/** The "Environment:" block after the root --help. */
export function cliEnvHelp(): string {
  const width = Math.max(...CLI_ENV_VARS.map((v) => v.name.length)) + 2;
  return ["", "Environment:", ...CLI_ENV_VARS.map((v) => `  ${v.name.padEnd(width)}${v.description}`)].join("\n");
}
