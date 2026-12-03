/**
 * `push vercel|netlify|cloudflare`: platforms the CLI copies a context to with
 * the user's own token. A push record only says what getmyenv last pushed.
 */
export const PUSH_PROVIDERS = ["vercel", "netlify", "cloudflare"] as const;
export type PushProvider = (typeof PUSH_PROVIDERS)[number];

export const PUSH_PROVIDER_TITLES: Record<PushProvider, string> = {
  vercel: "Vercel",
  netlify: "Netlify",
  cloudflare: "Cloudflare",
};

/**
 * Vercel environments and Netlify deploy contexts a push can target.
 * Cloudflare targets are Wrangler environments, named in the user's own
 * Wrangler config, so they have no fixed list (see `isPushTarget`).
 */
export const PUSH_PROVIDER_TARGETS: Record<PushProvider, readonly string[]> = {
  vercel: ["production", "preview", "development"],
  netlify: ["production", "deploy-preview", "branch-deploy", "dev"],
  cloudflare: [],
};

/** The push target for a Worker's top-level Wrangler config, used with no `--env`. */
export const CLOUDFLARE_TOP_LEVEL = "top-level";

/** A Wrangler environment name as getmyenv records it. Worker names allow letters, digits, - and _. */
export const WRANGLER_ENV_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;

/** A Cloudflare account id: 32 hex characters. */
export const CLOUDFLARE_ACCOUNT_ID_RE = /^[a-f0-9]{32}$/;

export function isPushTarget(provider: PushProvider, target: string): boolean {
  if (provider === "cloudflare") return target === CLOUDFLARE_TOP_LEVEL || WRANGLER_ENV_RE.test(target);
  return PUSH_PROVIDER_TARGETS[provider].includes(target);
}

/** The platform token push reads. Cloudflare's is the one Wrangler reads too. */
export const PUSH_TOKEN_ENV: Record<PushProvider, string> = {
  vercel: "VERCEL_TOKEN",
  netlify: "NETLIFY_AUTH_TOKEN",
  cloudflare: "CLOUDFLARE_API_TOKEN",
};

const AWS_LAMBDA_RESERVED = [
  "AWS_ACCESS_KEY_ID",
  "AWS_DEFAULT_REGION",
  "AWS_EXECUTION_ENV",
  "AWS_LAMBDA_FUNCTION_MEMORY_SIZE",
  "AWS_LAMBDA_FUNCTION_NAME",
  "AWS_LAMBDA_FUNCTION_VERSION",
  "AWS_LAMBDA_LOG_GROUP_NAME",
  "AWS_LAMBDA_LOG_STREAM_NAME",
  "AWS_REGION",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "LAMBDA_RUNTIME_DIR",
  "LAMBDA_TASK_ROOT",
  "TZ",
];

const RESERVED: Record<PushProvider, { prefix: string; names: Set<string> }> = {
  vercel: {
    prefix: "VERCEL_",
    names: new Set([...AWS_LAMBDA_RESERVED, "AWS_SECRET_KEY", "NOW_REGION"]),
  },
  netlify: {
    prefix: "NETLIFY_",
    names: new Set([
      ...AWS_LAMBDA_RESERVED,
      "BRANCH",
      "BUILD_ID",
      "CACHED_COMMIT_REF",
      "COMMIT_REF",
      "CONTEXT",
      "DEPLOY_ID",
      "DEPLOY_PRIME_URL",
      "DEPLOY_URL",
      "HEAD",
      "INCOMING_HOOK_BODY",
      "INCOMING_HOOK_TITLE",
      "INCOMING_HOOK_URL",
      "PULL_REQUEST",
      "REPOSITORY_URL",
      "REVIEW_ID",
      "SITE_ID",
      "SITE_NAME",
      "URL",
    ]),
  },
  // Wrangler's own settings. The push token itself never becomes a Worker secret.
  cloudflare: {
    prefix: "WRANGLER_",
    names: new Set([
      "CLOUDFLARE_ACCOUNT_ID",
      "CLOUDFLARE_API_KEY",
      "CLOUDFLARE_API_TOKEN",
      "CLOUDFLARE_EMAIL",
      "CLOUDFLARE_ENV",
      "CLOUDFLARE_INCLUDE_PROCESS_ENV",
      "CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV",
    ]),
  },
};

/** Names the platform sets itself or refuses. Push never writes or prunes them. */
export function isReservedPushName(provider: PushProvider, name: string): boolean {
  const r = RESERVED[provider];
  return name.startsWith(r.prefix) || r.names.has(name);
}

/** Slugs and names as the platforms issue them. Links are built from these only. */
export const PUSH_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/**
 * Environment variable settings page on the platform. Fixed hosts only.
 * Cloudflare: ownerSlug is the account id, externalName the Worker name.
 */
export function pushDestinationUrl(provider: PushProvider, ownerSlug: string, externalName: string): string | null {
  if (!PUSH_SLUG_RE.test(externalName) || (provider === "vercel" && !PUSH_SLUG_RE.test(ownerSlug))) return null;
  if (provider === "vercel") {
    return `https://vercel.com/${encodeURIComponent(ownerSlug)}/${encodeURIComponent(externalName)}/settings/environment-variables`;
  }
  if (provider === "cloudflare") {
    if (!CLOUDFLARE_ACCOUNT_ID_RE.test(ownerSlug)) return null;
    return `https://dash.cloudflare.com/${ownerSlug}/workers/services/view/${encodeURIComponent(externalName)}/production/settings`;
  }
  return `https://app.netlify.com/sites/${encodeURIComponent(externalName)}/configuration/env`;
}

export function pushTargetLabel(target: string): string {
  const words = target.replace(/-/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * "Vercel acme/web (Production)". Cloudflare: "Cloudflare Worker api-staging
 * (staging)". The account id is long and says little, so it is left out, and
 * a Wrangler environment keeps the name the user gave it.
 */
export function describePushDestination(d: {
  provider: PushProvider;
  ownerSlug: string;
  externalName: string;
  target: string;
}): string {
  if (d.provider === "cloudflare") {
    const env = d.target === CLOUDFLARE_TOP_LEVEL ? "top level" : `env ${d.target}`;
    return `Cloudflare Worker ${d.externalName} (${env})`;
  }
  return `${PUSH_PROVIDER_TITLES[d.provider]} ${d.ownerSlug}/${d.externalName} (${pushTargetLabel(d.target)})`;
}

/** The short "owner / name · target" chip label in the dashboard. */
export function pushShortLabel(d: { provider: PushProvider; ownerSlug: string; externalName: string; target: string }): string {
  if (d.provider === "cloudflare") {
    return `${d.externalName} · ${d.target === CLOUDFLARE_TOP_LEVEL ? "top level" : d.target}`;
  }
  return `${d.ownerSlug} / ${d.externalName} · ${pushTargetLabel(d.target)}`;
}

/**
 * The flag that picks the target again: `--target preview`, `--env staging`,
 * or nothing for the default. `--env=` is the top-level Worker. It is written
 * with `=` because Windows PowerShell 5.1 drops an empty "" argument.
 */
export function pushTargetFlag(provider: PushProvider, target: string): string {
  if (provider === "cloudflare") return target === CLOUDFLARE_TOP_LEVEL ? " --env=" : ` --env ${target}`;
  return target === "production" ? "" : ` --target ${target}`;
}
