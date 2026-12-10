import { isTrustedServer, untrustedServerMessage } from "./trusted-servers.js";

/** Production API default. Persist apiUrl on disk only when different. */
export const PRODUCTION_API = "https://getmyenv.com";

export function normalizeApiBase(url: string): string {
  return url.trim().replace(/\/$/, "");
}

/** True when url is the production default (nothing to persist on disk). */
export function isDefaultApiUrl(url: string | undefined | null): boolean {
  if (!url?.trim()) return true;
  return normalizeApiBase(url) === PRODUCTION_API;
}

/** Persist only when different from production. */
export function apiUrlForDisk(
  url: string | undefined | null
): string | undefined {
  if (!url?.trim() || isDefaultApiUrl(url)) return undefined;
  return normalizeApiBase(url);
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function isLocalHost(hostname: string): boolean {
  return LOCAL_HOSTS.has(hostname.toLowerCase());
}

/** https anywhere, http only for localhost. Returns the parsed URL or null. */
export function parseSafeUrl(raw: string): URL | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.username || url.password) return null;
  if (url.protocol === "https:") return url;
  if (url.protocol === "http:" && isLocalHost(url.hostname)) return url;
  return null;
}

/**
 * GETMYENV_PUSH_API_URL replaces the Vercel or Netlify API base, for tests
 * only: this machine, never another host, so the platform token cannot be
 * sent elsewhere by the environment.
 */
export function pushApiBase(fallback: string, env = process.env.GETMYENV_PUSH_API_URL): string {
  const raw = env?.trim();
  if (!raw) return fallback;
  const url = parseSafeUrl(raw);
  if (!url || !isLocalHost(url.hostname)) {
    throw new Error(`Refusing GETMYENV_PUSH_API_URL ${raw}. It is for tests: use http://localhost or http://127.0.0.1.`);
  }
  return normalizeApiBase(raw);
}

/** A token.json server other than getmyenv.com or this machine, which must be confirmed before use. */
export function needsServerConfirm(raw: string | undefined): boolean {
  const url = raw?.trim() ? parseSafeUrl(raw) : null;
  return Boolean(url) && !isDefaultApiUrl(raw) && !isLocalHost(url!.hostname);
}

/**
 * Pick the API base: --api-url, then GETMYENV_API_URL, then the gitignored
 * token.json, then production. project.json is committed, so it is never read.
 * token.json may have come with the folder, so another server named there is
 * used only once this machine confirmed it for `tokenRoot`.
 */
export function pickApiUrl(sources: {
  override?: string;
  env?: string;
  tokenFile?: string;
  /** The folder that holds token.json. */
  tokenRoot?: string;
}): string {
  const raw =
    sources.override?.trim() || sources.env?.trim() || sources.tokenFile?.trim() || PRODUCTION_API;
  const url = parseSafeUrl(raw);
  if (!url) {
    throw new Error(`Refusing API URL ${raw}. Use https, or http://localhost for local development.`);
  }
  const base = normalizeApiBase(raw);
  // Only token.json chose this server, and the folder may come from someone else.
  const fromTokenFile = !sources.override?.trim() && !sources.env?.trim() && Boolean(sources.tokenFile?.trim());
  if (fromTokenFile && needsServerConfirm(base) && !(sources.tokenRoot && isTrustedServer(sources.tokenRoot, base))) {
    throw new Error(untrustedServerMessage(base));
  }
  return base;
}
