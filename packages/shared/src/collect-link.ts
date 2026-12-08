import { COLLECT_MAX_NAMES } from "./facts.js";
import { COLLECT_ID_RE } from "./schemas.js";
import { isValidVariableName } from "./slug.js";

/**
 * The private pull link of a collect link made in the browser (/ask):
 *
 *   https://getmyenv.com/c/<id>/pull#<pullSecret>.<privateKey>.<expires>.<NAME,NAME>
 *
 * Everything after # stays in the browser and on the machine that pulls: the
 * pull secret proves who made the link, the X25519 private key (base64url)
 * opens the values, `expires` is the link's end in Unix seconds, and the names
 * are the only ones stored on pull, whatever the server sends.
 * Whoever holds this link can read the values. It is never sent to anyone.
 */
export type CollectPullLink = {
  origin: string;
  id: string;
  pullSecret: string;
  /** base64url, 32 bytes. */
  privateKey: string;
  expiresAt: string;
  names: string[];
};

const B64URL_32 = /^[A-Za-z0-9_-]{43}$/;

export function collectPullLink(link: CollectPullLink): string {
  const expires = Math.floor(new Date(link.expiresAt).getTime() / 1000);
  return `${link.origin}/c/${link.id}/pull#${link.pullSecret}.${link.privateKey}.${expires}.${link.names.join(",")}`;
}

/** Parse a pull link, or the fragment alone with the id. Null when any part is wrong. */
export function parseCollectPullFragment(id: string, fragment: string): Omit<CollectPullLink, "origin"> | null {
  if (!COLLECT_ID_RE.test(id)) return null;
  const parts = fragment.replace(/^#/, "").trim().split(".");
  if (parts.length !== 4) return null;
  const [pullSecret, privateKey, expires, rawNames] = parts as [string, string, string, string];
  if (!B64URL_32.test(pullSecret) || !B64URL_32.test(privateKey) || !/^\d{1,12}$/.test(expires)) return null;
  const names = rawNames.split(",");
  if (names.length < 1 || names.length > COLLECT_MAX_NAMES || !names.every(isValidVariableName)) return null;
  if (new Set(names).size !== names.length) return null;
  return { id, pullSecret, privateKey, expiresAt: new Date(Number(expires) * 1000).toISOString(), names };
}

export function parseCollectPullLink(raw: string): CollectPullLink | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const m = /^\/c\/([A-Za-z0-9_-]+)\/pull\/?$/.exec(url.pathname);
  if (!m) return null;
  const parsed = parseCollectPullFragment(m[1]!, url.hash);
  return parsed ? { origin: url.origin, ...parsed } : null;
}
