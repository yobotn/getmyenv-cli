import {
  ACCESS_GRANT_TTL_MS,
  AGENT_GRANT_DEFAULT_DURATION,
  AGENT_GRANT_DURATION_CHOICES,
  AGENT_GRANT_KEEP_HOURS,
  AGENT_GRANT_MAX_MS,
  HANDOFF_DEFAULT_EXPIRY,
  HANDOFF_EXPIRY_CHOICES,
  HANDOFF_KEEP_DAYS,
  HANDOFF_NO_PROJECT_MAX_EXPIRY,
  HANDOFF_PIN_DIGITS,
  HANDOFF_PIN_MAX_ATTEMPTS,
  COLLECT_PULL_DAYS,
  ACCESS_REQUEST_TTL_MS,
  INVITE_TTL_DAYS,
  LINK_REAUTH_WINDOW_MS,
  OAUTH_FLOW_TTL_MS,
  OTP_TTL_MS,
  REMEMBER_BROWSER_DAYS,
  SECURITY_EMAIL,
  SESSION_IDLE_DAYS,
  SESSION_MAX_DAYS,
  SIGNED_SHARES_CLI_VERSION,
  SUPER_ADMIN_TOKEN_TTL_MS,
  TOKEN_MAX_DAYS,
} from "./constants.js";
import { GUEST_MAX_KEYS, MAX_KEYS_PER_PROJECT, PILOT_MAX_CONTEXTS, PILOT_MAX_PROJECTS } from "./plans.js";

/**
 * Product facts that copy repeats: the homepage, docs, guides, llms, SEO, the
 * CLI and the dashboard. Change a number or a rule here and every surface
 * follows. `pnpm check:product` fails when copy types these numbers by hand.
 */

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** A guest project accepts writes until this long after its last CLI use. */
export const GUEST_ACTIVE_DAYS = 30;
/** Use never keeps a guest project active past this long after it was created. */
export const GUEST_MAX_DAYS = 180;
/** After expiry, reads (run, export) and claim still work for this long. */
export const GUEST_GRACE_DAYS = 30;
export const GUEST_ACTIVE_MS = GUEST_ACTIVE_DAYS * DAY_MS;
export const GUEST_MAX_MS = GUEST_MAX_DAYS * DAY_MS;
export const GUEST_GRACE_MS = GUEST_GRACE_DAYS * DAY_MS;

function plural(n: number, unit: string): string {
  return `${n} ${unit}${n === 1 ? "" : "s"}`;
}

/** How long an unlocked context key stays in the OS keychain. */
export const VAULT_UNLOCK_HOURS = 8;
export const VAULT_UNLOCK_MS = VAULT_UNLOCK_HOURS * HOUR_MS;
/** "8 hours". */
export const VAULT_UNLOCK_DURATION = plural(VAULT_UNLOCK_HOURS, "hour");

/** How long an approved machine request stays usable. */
export const ACCESS_GRANT_HOURS = ACCESS_GRANT_TTL_MS / HOUR_MS;
/** "1 hour". */
export const ACCESS_GRANT_DURATION = plural(ACCESS_GRANT_HOURS, "hour");

const MINUTE_MS = 60_000;
/** "5 minutes". How long a machine's access request waits for approval. */
export const ACCESS_REQUEST_DURATION = plural(ACCESS_REQUEST_TTL_MS / MINUTE_MS, "minute");
/** "10 minutes". How long an email login code works. */
export const LOGIN_CODE_DURATION = plural(OTP_TTL_MS / MINUTE_MS, "minute");
/** "7 days". How long a member invite link works. */
export const INVITE_DURATION = plural(INVITE_TTL_DAYS, "day");
/** "30 days". How long "Remember this browser" skips the login code. */
export const REMEMBER_BROWSER_DURATION = plural(REMEMBER_BROWSER_DAYS, "day");
/** "1 year". How long a folder or server token lasts at most. */
export const TOKEN_DURATION =
  TOKEN_MAX_DAYS % 365 === 0 ? plural(TOKEN_MAX_DAYS / 365, "year") : plural(TOKEN_MAX_DAYS, "day");
/** "8 hours". How long a super admin's CLI sign-in token lasts. */
export const SUPER_ADMIN_TOKEN_DURATION = plural(SUPER_ADMIN_TOKEN_TTL_MS / HOUR_MS, "hour");
/** "14 days". How long a browser session lasts at most. */
export const SESSION_DURATION = plural(SESSION_MAX_DAYS, "day");
/** "3 days". A browser session unused this long ends. */
export const SESSION_IDLE_DURATION = plural(SESSION_IDLE_DAYS, "day");
/** "10 minutes". How long the OAuth sign-in cookies live. */
export const OAUTH_FLOW_DURATION = plural(OAUTH_FLOW_TTL_MS / MINUTE_MS, "minute");
/** "15 minutes". Linking a sign-in provider needs a code entered within this long. */
export const LINK_REAUTH_DURATION = plural(LINK_REAUTH_WINDOW_MS / MINUTE_MS, "minute");

/** How long a request_values page from `getmyenv mcp` accepts values. */
export const REQUEST_VALUES_MINUTES = 15;
export const REQUEST_VALUES_MS = REQUEST_VALUES_MINUTES * MINUTE_MS;
/** "15 minutes". */
export const REQUEST_VALUES_DURATION = plural(REQUEST_VALUES_MINUTES, "minute");
/** Wrong Vault passwords a request_values page takes before it closes. */
export const REQUEST_VALUES_MAX_ATTEMPTS = 3;

/** run hides values this long or longer in the app's output when it is not a terminal. */
export const RUN_MASK_MIN_CHARS = 8;
/** "1 hour", "24 hours", "7 days": a handoff --expires choice in words. */
export function handoffExpiryDuration(ms: number): string {
  return ms >= 2 * DAY_MS && ms % DAY_MS === 0 ? plural(ms / DAY_MS, "day") : plural(ms / HOUR_MS, "hour");
}
/** "1h, 24h or 7d". */
export const HANDOFF_EXPIRY_LIST = (() => {
  const keys = Object.keys(HANDOFF_EXPIRY_CHOICES);
  return `${keys.slice(0, -1).join(", ")} or ${keys.at(-1)}`;
})();
/** "24 hours". */
export const HANDOFF_DEFAULT_DURATION = handoffExpiryDuration(HANDOFF_EXPIRY_CHOICES[HANDOFF_DEFAULT_EXPIRY]);
/** "7 days". The longest a handoff link works. */
export const HANDOFF_MAX_DURATION = handoffExpiryDuration(HANDOFF_EXPIRY_CHOICES["7d"]);
/** "7 days". How long handoff status remembers an opened or expired link. */
export const HANDOFF_KEEP_DURATION = plural(HANDOFF_KEEP_DAYS, "day");
/** "24 hours". The longest a link made without a project works. */
export const HANDOFF_NO_PROJECT_MAX_DURATION = handoffExpiryDuration(HANDOFF_EXPIRY_CHOICES[HANDOFF_NO_PROJECT_MAX_EXPIRY]);

/** Names one collect link can ask for. */
export const COLLECT_MAX_NAMES = 20;
/** Characters in a collect --note. */
export const COLLECT_NOTE_MAX = 200;
/** "7 days". How long values sent through a collect link wait for collect pull. */
export const COLLECT_PULL_DURATION = plural(COLLECT_PULL_DAYS, "day");

/** "15 minutes", "1 hour", "8 hours": a grant --for choice in words. */
export function agentGrantDuration(ms: number): string {
  return ms % HOUR_MS === 0 ? plural(ms / HOUR_MS, "hour") : plural(ms / MINUTE_MS, "minute");
}
/** "15m, 30m, 1h or 8h". */
export const AGENT_GRANT_DURATION_LIST = (() => {
  const keys = Object.keys(AGENT_GRANT_DURATION_CHOICES);
  return `${keys.slice(0, -1).join(", ")} or ${keys.at(-1)}`;
})();
/** "30 minutes". */
export const AGENT_GRANT_DEFAULT_WORDS = agentGrantDuration(AGENT_GRANT_DURATION_CHOICES[AGENT_GRANT_DEFAULT_DURATION]);
/** "8 hours". The longest a grant lasts. */
export const AGENT_GRANT_MAX_WORDS = agentGrantDuration(AGENT_GRANT_MAX_MS);
/** "24 hours". How long grant status remembers an ended grant. */
export const AGENT_GRANT_KEEP_WORDS = plural(AGENT_GRANT_KEEP_HOURS, "hour");
/** Names one grant can hold. */
export const AGENT_GRANT_MAX_NAMES = 50;

export const MAX_VALUES_PER_REQUEST = 500;
export const MAX_CIPHERTEXT_CHARS = 200_000;
/** Plaintext that fits in MAX_CIPHERTEXT_CHARS after encryption and base64, rounded down. */
export const MAX_VALUE_TEXT_KB = 145;

/** Oldest Node.js major the CLI supports. Matches `engines.node` in packages/cli/package.json. */
export const NODE_MAJOR = 24;

const RUN_WHERE = `Run getmyenv where your app starts: your machine, the server, the CI job, or the container's start command. It needs Node ${NODE_MAJOR} or newer there. run is the default. If getmyenv can't run where the app starts, export writes a plaintext .env instead.`;

export const FACTS = {
  runWhere: RUN_WHERE,
  runNeedsServer:
    "run fetches the values from getmyenv each time it starts. If it can't reach the server, the command does not start. A running process keeps its values.",
  processGetsValues:
    "The process that run starts gets readable values as environment variables, and so do its child processes. export writes them to a plaintext file.",
  runIgnoresEnvFile: "run does not read .env files. Delete them when you are ready.",
  runExplainHint: "npx getmyenv run --explain lists every name and where it comes from. Never values.",
  tokenLifetime: `Tokens last up to ${TOKEN_DURATION}.`,
  superAdminTokenLifetime: `Super admin tokens last ${SUPER_ADMIN_TOKEN_DURATION}.`,
  guestLifecycle: `A guest project stays active while the CLI uses it. After ${GUEST_ACTIVE_DAYS} days without use, or ${GUEST_MAX_DAYS} days after it was created, values can't change. For ${GUEST_GRACE_DAYS} more days, run still works and it can still be claimed. Unclaimed projects may be deleted after that.`,
  guestShort: `It stays active while you use it, up to ${GUEST_MAX_DAYS} days. Claim it to keep it.`,
  readOnlyWho: "Only the owner sets Read-only values, in the dashboard.",
  analyticsScope:
    "Analytics loads on public pages only. It never loads on sign-in, signup, claim or the dashboard, where the vault unlocks.",
  nodeAnyLanguage: `The CLI needs Node ${NODE_MAJOR} or newer where the app starts, also in a Python, Ruby or PHP container.`,
  defaultContexts: "New projects start with Development (open) and Production (Read-only).",
  guestContexts: "Guest projects have Development only. Claiming adds Production (Read-only).",
  claimHandoff:
    "Keep claim.json private. Do not print it, paste it in chat, or add it to git. The human runs npx getmyenv claim in the same folder, and claim reads it.",
  guestPrint:
    "At a terminal, guest prints the claim code and guest passphrase once. Run by an agent or a script, it prints neither, and claim.json is the only copy.",
  claimLoss: "If the folder is lost before claim, the project cannot be claimed.",
  askFillWarning:
    "getmyenv never asks you for keys. Fill this in only if someone you know asked you for these values.",
  templateFile:
    "Commit .getmyenv/template.json. It lists the variable names, never values. In a fresh clone, npx getmyenv can start a new project from it and asks for each value.",
  templateFileRecovery: "A clone with .getmyenv/template.json can start a new project with the same names.",
  templateFileNewProject: "Values, members and tokens do not carry over.",
  committedFiles:
    "Commit .getmyenv/project.json and .getmyenv/template.json. token.json, claim.json, collect.json and grant.json stay local and are gitignored.",
  claimUnlock: `After claim, values open with the human's Vault password. The human runs npx getmyenv run -- <start command> once in a terminal to unlock. Then run works without a prompt for ${VAULT_UNLOCK_DURATION}.`,
  agentRunOrExport: `Ask the human once, in one message: where will the app run, and use getmyenv at runtime or as a manager only? Recommend runtime: npx getmyenv run -- <command> passes the values to the process, with no .env file on disk. Manager only: npx getmyenv export writes a plaintext .env for tools that read one, and the scripts stay as they are. ${RUN_WHERE} If you cannot ask, use runtime for local development.`,
  agentSecretInput:
    "In the same message, ask how to enter secret values. First declare the names with no values: npx getmyenv set KEY1= KEY2=. Names are safe to share. Then recommend the hidden prompt: the human runs npx getmyenv set --missing in a terminal and types each value, which never enters the chat. With an account, the dashboard works too. If the human pastes a value in chat instead, it is sent to your AI provider, so tell them to rotate it at its provider afterwards. Values not secret, like LOG_LEVEL, can use set KEY=value. import reads .env files directly. If you cannot ask, declare the names and tell the human to run npx getmyenv set --missing.",
  envFileScripts:
    "With runtime, remove --env-file=.env only from scripts that load that file. run already puts the values in the environment, and node stops with an error when the file is missing.",
  pilotShort: `Accounts created during the pilot stay free: up to ${PILOT_MAX_PROJECTS} projects, ${PILOT_MAX_CONTEXTS} contexts each.`,
  pilotLimits: `Accounts created during the pilot stay free, up to ${PILOT_MAX_PROJECTS} projects you own, ${PILOT_MAX_CONTEXTS} contexts each. Projects shared with you do not count.`,
  keyLimits: `A project holds up to ${MAX_KEYS_PER_PROJECT} variable names. A guest project holds up to ${GUEST_MAX_KEYS} until it is claimed.`,
  valueLimits: `Up to ${MAX_VALUES_PER_REQUEST} values per request. Each value's ciphertext is up to ${MAX_CIPHERTEXT_CHARS.toLocaleString("en-US")} characters, about ${MAX_VALUE_TEXT_KB} KB of text.`,
  handoffOnce: "The link works once. Anyone who has it can open it once, until it expires.",
  handoffNoProject: `In a folder without a getmyenv project, handoff asks for the value in a hidden prompt and makes the link anyway. No account, no setup. These links work for at most ${HANDOFF_NO_PROJECT_MAX_DURATION}, and handoff status cannot list them.`,
  handoffServer:
    "The value is encrypted on your machine with a new random key. The key is only in the part of the link after #, which browsers never send to a server. getmyenv stores the ciphertext, deletes it when the link is opened (Reveal in the browser, or receive) or within minutes after it expires, and never sees the key. A chat or mail preview, or a plain fetch of the link, does not open it. Until it is opened, the link is the secret.",
  handoffPageCode:
    "The page that opens the link runs JavaScript from getmyenv's server, the same trust as the dashboard. To skip the browser, store the value with npx getmyenv receive.",
  handoffPin: `A link can also have a ${HANDOFF_PIN_DIGITS}-digit PIN. Send the PIN another way, for example by phone. The value is encrypted with the key in the link and the PIN together, and the server keeps the ciphertext until the PIN is right. After ${HANDOFF_PIN_MAX_ATTEMPTS} wrong PINs it deletes the ciphertext.`,
  handoffSendPage:
    "The send page runs JavaScript from getmyenv's server, the same trust as the dashboard. It encrypts the value in your browser and sends only the ciphertext. To skip the browser, use npx getmyenv handoff in a terminal.",
  handoffAgents:
    "handoff needs a terminal, so an AI agent that runs commands without one cannot make a link. receive and collect pull store values and never print them. The MCP server has no tool for handoff or receive. These checks stop mistakes. They are not a security boundary: an agent that controls a terminal, or reads files in the folder, is trusted like you.",
  linkInChat:
    "A handoff link or a pull link is the secret until it is used: the key is after the #. Pasted into an AI chat, it goes to your AI provider, like a value. To give a handoff link to an agent, copy it and tell the agent to run npx getmyenv receive --clipboard -- <command>: the link goes from your clipboard to the CLI, never through the chat. Agents that need values can also ask with collect.",
  collectPullOutput:
    "collect pull prints names and status only: which names it set in which context, which were not sent, and how many links still wait. It exits with code 1 when a link fails. Then the app gets the values with npx getmyenv run -- <command>.",
  collectAgent:
    `An agent can ask for values itself, with no project: it runs npx getmyenv collect NAME..., you open the link and type the values in your browser, and once they arrive it runs npx getmyenv collect pull -- <command>, which gives them to that command and stores nothing. To keep them in a project instead, collect pull stores them without printing them; that needs a project the agent can unlock: a guest project, or an account project you unlocked in a terminal on this machine in the last ${VAULT_UNLOCK_DURATION}, with no agent grant active. The private key waits in .getmyenv/collect.json until pull, so this keeps values out of the chat, not away from an agent that reads files.`,
  deliverCommand:
    "Put a command after -- and receive or collect pull gives the values to that command only: in its environment, and with --stdin as NAME=value lines on its input, for example ssh adding them to a server's env file. No project, no account, nothing stored, nothing printed by getmyenv, and piped output hides the values. A collect link's values are deleted only when the command succeeds. Like run, this stops mistakes and is not a security boundary: a command can still print what it is given.",
  collectOnce: "The link takes values once, until it expires. Opening the page does not use it up. Only sending does.",
  collectServer: `The link holds a new public key after #, which browsers never send to a server. The page encrypts each value in the browser to that key. getmyenv stores ciphertext it cannot open, and deletes it after collect pull, or ${COLLECT_PULL_DURATION} after it was sent.`,
  collectLocalKey:
    "The private key that opens the values stays on this machine, in .getmyenv/collect.json, which is gitignored. Run collect pull in the same folder. collect pull deletes the key once the values are stored.",
  collectNoProject: `In a folder without a getmyenv project, collect makes the link anyway. No account, no setup. The link works for at most ${HANDOFF_NO_PROJECT_MAX_DURATION}. When the values arrive, collect pull offers to keep them encrypted in a project, with no account needed, or shows each one once in the terminal. It never shows them into a pipe or a file.`,
  collectPageCode:
    "The page runs JavaScript from getmyenv's server, the same trust as the dashboard. It keeps nothing after it sends the values.",
  agentGrant:
    "An agent grant limits which names an AI agent on this machine can run with, from which context, and for how long. The server logs each use. The agent's app still sees the granted values, so the agent can read those values while the grant lasts.",
  agentGrantShort:
    "An agent that runs your app can read the values the app gets. An agent grant limits which names and for how long, and the server logs each use.",
  agentGrantKey:
    "grant encrypts only the chosen values with a new random key. The key stays on this machine in .getmyenv/grant.json, which is gitignored. getmyenv stores the ciphertext, refuses it after the grant ends, deletes it within minutes, and never has the key.",
  agentGrantLock:
    "grant locks the vault on this machine first, like npx getmyenv lock. A grant limits an agent only while the vault stays locked on that machine. While a grant is active in the folder, unlocking in a terminal does not keep keys in the OS keychain.",
  agentGrantWho:
    "grant needs a terminal, so an agent cannot grant itself. It needs a signed-in account: a guest project's key is in .getmyenv/claim.json, which an agent in the folder can read. Read-only contexts and server tokens cannot use grants.",
  agentGrantLimit:
    "A grant limits a well-behaved agent only. Any program that runs as the same OS user can fake a terminal, read the OS keychain after any unlock, or use a later unlock from another checkout.",
  agentGrantGuard:
    "While a grant is active, run, receive and collect pull without a terminal keep values hidden in the output and refuse --no-mask, and export, push and handoff refuse. This guards against mistakes. It is not a security boundary.",
  pinCli: `On servers and in CI, pin the version, like npx getmyenv@<version>, so a start never runs a release you have not tried. To start without the npm registry too, add getmyenv to dependencies and run the installed copy.`,
  vaultKeyMismatch: `The public key getmyenv sent does not match your private key, so nothing was sealed to it. Do not set values. Write to ${SECURITY_EMAIL}.`,
  shareSignatureInvalid: `A context key from getmyenv has a signature that does not verify, so it was not used. Do not set values. Write to ${SECURITY_EMAIL}.`,
  shareUnsigned: `getmyenv sent an unsigned context key for a context this device saw signed before, so it was not used. If a teammate's getmyenv is older than ${SIGNED_SHARES_CLI_VERSION}, ask them to update and the owner to reset that context. Otherwise write to ${SECURITY_EMAIL}.`,
  shareSignerUnknown: "This context key is signed by a key this device does not know as the project owner's. Compare the fingerprints with the owner, by a channel you trust, before you accept it.",
  serverTooOldForSigning: "This getmyenv server does not check signed context keys yet, so this CLI does not write to it. Ask its owner to update it, or use an older CLI.",
  vaultUnlock: `Unlocked context keys stay in the OS keychain for ${VAULT_UNLOCK_DURATION}, or until npx getmyenv lock.`,
  accessGrant: `Approval gives a machine a one-time grant for ${ACCESS_GRANT_DURATION}.`,
  accessRequest: `A machine's request waits up to ${ACCESS_REQUEST_DURATION} for approval.`,
  allowlistIpv6: "If the machine connects over IPv6, add its IPv6 range too, like 2001:db8::/64.",
  revokeRunning: "Revoking stops new reads. A running process keeps the values it started with until it restarts.",
  browserUnlock: "The dashboard unlocks the vault per browser tab, in memory. Reload, close the tab, or Lock, and the keys are gone.",
  recoveryCode:
    "Your recovery code opens your vault if you forget the Vault password. It stays with you. We never see it and cannot recover it.",
  keyHierarchy:
    "One Vault password per account. It unlocks your encrypted private key on your device. Your private key opens the context keys shared with you. Each context has its own random key. Each reader (you, each member, each server token) gets their own sealed copy. The recovery code unlocks the same private key.",
  keyHierarchyShort:
    "One Vault password per account unlocks your private key on your device. Each context has its own key, and each reader gets their own sealed copy.",
  backupOpens:
    "A backup opens with the Vault password or the recovery code in effect when it was made. A newer Vault password or recovery code does not open it.",
  backupAfterReset:
    "After a vault reset, an older backup still opens with the Vault password or recovery code it was made with. Restoring it puts its values back, readable with your new key. It does not bring back the old vault.",
  vaultRecover:
    "We cannot recover your Vault password. Your recovery code lets you set a new one and keeps every value.",
  vaultReset:
    "Lost the Vault password and the recovery code? Choose \"Forgot your Vault password?\" and reset the vault. Names, contexts and members stay. Values only you could open are deleted, and you set them again. Contexts a member or server token still reads keep their values until you reset them.",
} as const;
