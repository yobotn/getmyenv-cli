import { describe, expect, it } from "vitest";
import { rotationNotice } from "./status.js";

describe("rotationNotice", () => {
  it("names the contexts, links the members tab and says to change provider keys", () => {
    const text = rotationNotice(["production", "staging"], "https://getmyenv.com", "12");
    expect(text).toContain("Rotate the key for production, staging");
    expect(text).toContain("https://getmyenv.com/projects/12/settings?tab=members");
    expect(text).toMatch(/change the real keys at each provider/);
  });
});
