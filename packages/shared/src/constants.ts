import { compareVersions } from "./version.js";

const DAY_MS = 24 * 60 * 60 * 1000;

export const LOCAL_DIR = ".getmyenv";
/** How long a machine's access request waits for approval. */
export const ACCESS_REQUEST_TTL_MS = 5 * 60_000;
/** Access grant lifetime after approval. Single-use on first fetch. */
export const ACCESS_GRANT_TTL_MS = 60 * 60 * 1000;
/** How long an email login code works. */
export const OTP_TTL_MS = 10 * 60 * 1000;
export const OTP_MAX_ATTEMPTS = 5;
/** How long a member invite link works. */
export const INVITE_TTL_DAYS = 7;
export const INVITE_TTL_MS = INVITE_TTL_DAYS * DAY_MS;
/** "Remember this browser" skips the email login code for this long. */
export const REMEMBER_BROWSER_DAYS = 30;
export const REMEMBER_BROWSER_MS = REMEMBER_BROWSER_DAYS * DAY_MS;
/** Folder and server tokens expire after this long. Super admin tokens are shorter. */
export const TOKEN_MAX_DAYS = 365;
export const TOKEN_MAX_MS = TOKEN_MAX_DAYS * DAY_MS;
/** CLI sign-in tokens of a super admin expire after this long. */
export const SUPER_ADMIN_TOKEN_TTL_MS = 8 * 60 * 60 * 1000;
/** Linking a sign-in provider needs a code entered within this long. */
export const LINK_REAUTH_WINDOW_MS = 15 * 60_000;
/** General contact, also for a lost authenticator. Same address as the contact page. */
export const CONTACT_EMAIL = "hello@getmyenv.com";
/** Vulnerability reports. SECURITY.md and the contact page name it too. */
export const SECURITY_EMAIL = "security@getmyenv.com";
/** A browser session lasts at most this long. */
export const SESSION_MAX_DAYS = 14;
export const SESSION_MAX_MS = SESSION_MAX_DAYS * DAY_MS;
/** A browser session unused for this long ends, even before it expires. */
export const SESSION_IDLE_DAYS = 3;
export const SESSION_IDLE_MS = SESSION_IDLE_DAYS * DAY_MS;
/** The OAuth state, verifier and trust cookies live this long. */
export const OAUTH_FLOW_TTL_MS = 10 * 60_000;

/** Oldest CLI the API accepts. Older CLIs get "Update: npx getmyenv@latest". */
export const MIN_CLI_VERSION = "1.5.0";
/**
 * The first CLI that signs every key share it writes (format 3). The server
 * refuses unsigned shares from this version on, and takes them from older
 * CLIs until MIN_CLI_VERSION reaches it.
 */
export const SIGNED_SHARES_CLI_VERSION = "1.7.0";
/**
 * Vault values are written as version 3 (bound to context and key version)
 * once every CLI the API accepts can read them. Older CLIs read version 2
 * only. Raising MIN_CLI_VERSION to SIGNED_SHARES_CLI_VERSION turns it on.
 */
export function writesContextValueV3(minCliVersion: string = MIN_CLI_VERSION): boolean {
  return compareVersions(minCliVersion, SIGNED_SHARES_CLI_VERSION) >= 0;
}

/**
 * Open: CLI can read and write. Machines are granted automatically.
 * Locked: CLI is read-only, needs an allowlisted IP and a trusted or approved
 * machine. The server token's new machine policy decides the rest.
 */
export const PROTECTIONS = ["open", "locked"] as const;
export type Protection = (typeof PROTECTIONS)[number];

/** Contexts every new project starts with. */
export const DEFAULT_CONTEXTS = [
  { name: "Development", slug: "development", protection: "open" },
  { name: "Production", slug: "production", protection: "locked" },
] as const satisfies ReadonlyArray<{
  name: string;
  slug: string;
  protection: Protection;
}>;

export const DEFAULT_CONTEXT_SLUG = "development";

/** A new context with the slug `production` starts locked. Others start open. */
export function defaultProtectionForSlug(slug: string): Protection {
  return slug === "production" ? "locked" : "open";
}

/**
 * folder: open contexts, minted by browser sign-in in a project folder.
 * guest: open contexts on an unclaimed project.
 * server: one read-only context, IP allowlist required.
 */
export const TOKEN_KINDS = ["folder", "guest", "server"] as const;
export type TokenKind = (typeof TOKEN_KINDS)[number];

/**
 * What a server token does when an untrusted machine reads its context.
 * ask: pending request for the owner. auto: trust the machine on first read
 * (narrow allowlists only). blocked: refuse, trust it in the dashboard.
 */
export const NEW_MACHINE_POLICIES = ["ask", "auto", "blocked"] as const;
export type NewMachinePolicy = (typeof NEW_MACHINE_POLICIES)[number];

export const NEW_MACHINE_POLICY_LABELS: Record<NewMachinePolicy, string> = {
  ask: "Ask me",
  auto: "Trust from these IPs",
  blocked: "Blocked",
};

/** admin = signed-up dashboard user; super_admin = platform owner (/admin). */
export const USER_ROLES = ["admin", "super_admin"] as const;
export type UserRole = (typeof USER_ROLES)[number];

export const WEBHOOK_HEADERS = {
  event: "X-Getmyenv-Event",
  delivery: "X-Getmyenv-Delivery",
  signature: "X-Getmyenv-Signature",
  timestamp: "X-Getmyenv-Timestamp",
} as const;

/** How long a handoff link can stay unopened. `handoff --expires` takes one of these. */
export const HANDOFF_EXPIRY_CHOICES = { "1h": 60 * 60 * 1000, "24h": DAY_MS, "7d": 7 * DAY_MS } as const;
export type HandoffExpiry = keyof typeof HANDOFF_EXPIRY_CHOICES;
export const HANDOFF_DEFAULT_EXPIRY: HandoffExpiry = "24h";
export const HANDOFF_MAX_MS = HANDOFF_EXPIRY_CHOICES["7d"];
/** Opened and expired handoffs keep their name and times this long, for `handoff status`. Never the value. */
export const HANDOFF_KEEP_DAYS = 7;
export const HANDOFF_KEEP_MS = HANDOFF_KEEP_DAYS * DAY_MS;

/**
 * `handoff` in a folder without a getmyenv project: no token, so the server
 * limits these links by IP and in total, and keeps them shorter and smaller.
 */
export const HANDOFF_NO_PROJECT_MAX_EXPIRY: HandoffExpiry = "24h";
export const HANDOFF_NO_PROJECT_MAX_MS = HANDOFF_EXPIRY_CHOICES[HANDOFF_NO_PROJECT_MAX_EXPIRY];
/** Links one IP can make per hour without a project. */
export const HANDOFF_NO_PROJECT_PER_HOUR = 10;
/** Unopened links without a project, for every sender together. */
export const HANDOFF_NO_PROJECT_MAX_ACTIVE = 500;
/**
 * Unopened links without a project from one network (IPv4 /24, IPv6 /48), so
 * a few networks cannot fill HANDOFF_NO_PROJECT_MAX_ACTIVE for everyone.
 */
export const HANDOFF_NO_PROJECT_MAX_ACTIVE_PER_NETWORK = 25;
/** Ciphertext characters for one value sent without a project: a key or a certificate fits. */
export const HANDOFF_NO_PROJECT_MAX_CIPHERTEXT_CHARS = 16_384;
/** Wrong PINs a handoff link takes before the server deletes its ciphertext. */
export const HANDOFF_PIN_MAX_ATTEMPTS = 5;
/** Digits in a handoff PIN. Same as HANDOFF_PIN_LENGTH in @getmyenv/crypto. */
export const HANDOFF_PIN_DIGITS = 6;

/**
 * `collect`: a one-time link that asks someone without an account for values.
 * The link takes values until it expires (HANDOFF_EXPIRY_CHOICES). Values sent
 * through it wait this long for `collect pull`, then the sweeper deletes them.
 */
export const COLLECT_PULL_DAYS = 7;
export const COLLECT_PULL_MS = COLLECT_PULL_DAYS * DAY_MS;
/** Names, times and states stay this long after a link ends, for `collect status`. Never values. */
export const COLLECT_KEEP_MS = HANDOFF_KEEP_MS;
/**
 * `collect` in a folder without a getmyenv project: no token, so the server
 * limits these links by IP and in total, like handoff without a project. The
 * CLI keeps a pull secret; the server stores only its hash.
 */
export const COLLECT_NO_PROJECT_MAX_MS = HANDOFF_NO_PROJECT_MAX_MS;
/** Links one IP can make per hour without a project. */
export const COLLECT_NO_PROJECT_PER_HOUR = 10;
/** Links without a project waiting for values, for every sender together. */
export const COLLECT_NO_PROJECT_MAX_ACTIVE = 500;
/** Links without a project waiting for values from one network (IPv4 /24, IPv6 /48). */
export const COLLECT_NO_PROJECT_MAX_ACTIVE_PER_NETWORK = 25;

/** Unclaimed guest projects still active, for every creator together. */
export const GUEST_MAX_ACTIVE = 2000;
/** Unclaimed guest projects still active per creating IP (IPv4, or IPv6 /64). */
export const GUEST_ACTIVE_PER_IP = 3;

/**
 * `grant`: lets an AI agent on this machine run the app with chosen names from
 * one context, for a fixed time. `grant --for` takes one of these.
 */
export const AGENT_GRANT_DURATION_CHOICES = {
  "15m": 15 * 60_000,
  "30m": 30 * 60_000,
  "1h": 60 * 60_000,
  "8h": 8 * 60 * 60_000,
} as const;
export type AgentGrantDuration = keyof typeof AGENT_GRANT_DURATION_CHOICES;
export const AGENT_GRANT_DEFAULT_DURATION: AgentGrantDuration = "30m";
export const AGENT_GRANT_MAX_MS = AGENT_GRANT_DURATION_CHOICES["8h"];
/** Ended and expired grants keep their names, times and use count this long, for `grant status`. Never values. */
export const AGENT_GRANT_KEEP_HOURS = 24;
export const AGENT_GRANT_KEEP_MS = AGENT_GRANT_KEEP_HOURS * 60 * 60_000;

/** The hourly retention sweep (apps/web/src/lib/retention.ts) deletes older rows. The privacy page states these. */
export const EVENT_KEEP_DAYS = 365;
export const WEBHOOK_DELIVERY_KEEP_DAYS = 30;
/** Webhook endpoints one project can have. */
export const WEBHOOK_MAX_PER_PROJECT = 10;
/** Ended agent grants and access requests, after they expire. */
export const ACCESS_KEEP_DAYS = 30;

/** Rate limit counters, keyed by an email or IP, are deleted this long after their window starts. */
export const RATE_LIMIT_KEEP_DAYS = 2;
/** CLI sign-in and claim sessions are deleted this long after they expire. */
export const CLI_SIGN_IN_KEEP_DAYS = 1;
