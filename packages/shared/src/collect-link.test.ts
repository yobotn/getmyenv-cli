import { describe, expect, it } from "vitest";
import { collectPullLink, parseCollectPullLink } from "./collect-link.js";

const ID = "a".repeat(22);
const SECRET = "S".repeat(43);
const KEY = "K".repeat(43);

describe("collect pull link", () => {
  it("round-trips", () => {
    const link = collectPullLink({
      origin: "https://getmyenv.com",
      id: ID,
      pullSecret: SECRET,
      privateKey: KEY,
      expiresAt: "2026-12-08T10:00:00.000Z",
      names: ["API_KEY", "STRIPE_SECRET_KEY"],
    });
    expect(link).toBe(`https://getmyenv.com/c/${ID}/pull#${SECRET}.${KEY}.1796724000.API_KEY,STRIPE_SECRET_KEY`);
    expect(parseCollectPullLink(link)).toEqual({
      origin: "https://getmyenv.com",
      id: ID,
      pullSecret: SECRET,
      privateKey: KEY,
      expiresAt: "2026-12-08T10:00:00.000Z",
      names: ["API_KEY", "STRIPE_SECRET_KEY"],
    });
  });

  it("refuses a cut or changed link", () => {
    const ok = `https://getmyenv.com/c/${ID}/pull#${SECRET}.${KEY}.1796724000.API_KEY`;
    expect(parseCollectPullLink(ok)).not.toBeNull();
    expect(parseCollectPullLink(ok.slice(0, -10))).toBeNull();
    expect(parseCollectPullLink(ok.replace("/pull", ""))).toBeNull();
    expect(parseCollectPullLink(ok.replace("API_KEY", "API_KEY,API_KEY"))).toBeNull();
    expect(parseCollectPullLink(ok.replace("API_KEY", "bad name"))).toBeNull();
    expect(parseCollectPullLink(`ftp://getmyenv.com/c/${ID}/pull#${SECRET}.${KEY}.1.A`)).toBeNull();
    expect(parseCollectPullLink("not a link")).toBeNull();
  });
});
