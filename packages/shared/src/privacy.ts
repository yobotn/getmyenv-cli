/**
 * Personal and device data we store, as the privacy page shows it.
 * `scripts/check-privacy.mjs` compares `fields` with apps/web/prisma/schema.prisma:
 * a personal field in the schema must be listed here, and every listed field
 * must exist. Entries are "Model.field".
 */
export type PrivacyItem = { text: string; fields: readonly string[] };

export const PRIVACY_DATA = {
  account: [
    {
      text: "Email, and an optional name from Settings, GitHub, or Google.",
      fields: ["User.email", "User.name"],
    },
    {
      text: "An optional GitHub or Google link, with the email that provider shares.",
      fields: ["OAuthIdentity.email"],
    },
    { text: "Session tokens.", fields: [] },
    { text: "The email each login code is sent to.", fields: ["EmailOtp.email"] },
    { text: "Emails you invite to a project.", fields: ["ProjectInvite.email"] },
    {
      text: "A copy of each email we send you: address, subject, text and delivery status. Login codes and links are removed from the copy.",
      fields: ["EmailLog.fromEmail", "EmailLog.toEmail"],
    },
    {
      text: "Emails you send to a getmyenv address: sender, subject and text. Attachments are not kept.",
      fields: ["InboundEmail.fromEmail", "InboundEmail.toEmail"],
    },
  ],
  network: [
    {
      text: "IP address, country, and user agent on browser sessions, tokens, and security events.",
      fields: [
        "Session.ip",
        "Session.country",
        "Session.userAgent",
        "Token.ip",
        "Token.country",
        "Token.userAgent",
        "SecurityEvent.ip",
        "SecurityEvent.country",
        "SecurityEvent.userAgent",
      ],
    },
    {
      text: "IP address, country, and user agent of a terminal that asks to sign in, shown to you on the approval page. Deleted a day after the request expires.",
      fields: ["CliAuthSession.requesterIp", "CliAuthSession.requesterCountry", "CliAuthSession.requesterUserAgent"],
    },
    {
      text: "IP address and user agent when a guest project is created, until it is claimed.",
      fields: ["Project.guestCreatedIp", "Project.guestCreatedIpKey", "Project.guestCreatedUserAgent"],
    },
    {
      text: "The network part of the IP that made a one-time link or ask link without a project (an IPv4 /24 or IPv6 /48), to limit links per network. Deleted with the link.",
      fields: ["Handoff.creatorNetwork", "CollectRequest.creatorNetwork"],
    },
    { text: "Country on activity events.", fields: ["ActivityEvent.country"] },
    {
      text: "The IP of a server token read refused by its allowlist, on that activity event. The project owner sees it in Activity.",
      fields: [],
    },
    { text: "The country your account signed up from.", fields: ["User.signupCountry"] },
    { text: "The user agent of each remembered browser.", fields: ["TrustedDevice.userAgent"] },
    {
      text: "The name of each passkey. It starts as the browser and system it was added on, and you can rename it.",
      fields: ["Passkey.name"],
    },
    {
      text: "The IP or CIDR allowlist you set on a server token.",
      fields: ["Token.allowedCidrs"],
    },
    {
      text: "The IP address and country each machine access request came from, shown to the project owner on Requests.",
      fields: ["AccessRequest.ip", "AccessRequest.country"],
    },
    {
      text: "Rate limit counters, named by the email or IP they limit, deleted after their window ends.",
      fields: ["RateLimitBucket.key"],
    },
  ],
} as const satisfies Record<string, readonly PrivacyItem[]>;

/**
 * "Last updated" for each legal page, as YYYY-MM-DD. The hash covers the page
 * source (and PRIVACY_DATA for privacy). `pnpm check:privacy` fails when the
 * content changes and the date and hash do not, and prints the new hash.
 */
export const LEGAL_PAGES = {
  privacy: {
    path: "apps/web/src/app/privacy/page.tsx",
    updated: "2026-12-10",
    hash: "d107cc34769b7802",
  },
  terms: {
    path: "apps/web/src/app/terms/page.tsx",
    updated: "2026-11-16",
    hash: "1949b2c8ffa06818",
  },
} as const;

export type LegalPage = keyof typeof LEGAL_PAGES;

/** "October 1, 2026" for a legal page. */
export function legalUpdatedLabel(page: LegalPage): string {
  return new Date(`${LEGAL_PAGES[page].updated}T00:00:00Z`).toLocaleDateString("en-US", {
    timeZone: "UTC",
    year: "numeric",
    month: "long",
    day: "numeric",
  });
}
