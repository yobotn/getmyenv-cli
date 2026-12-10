import { describe, expect, it } from "vitest";
import { MIN_CLI_VERSION, SIGNED_SHARES_CLI_VERSION, writesContextValueV3 } from "./constants.js";
import { compareVersions } from "./version.js";

describe("vault values are written as version 3 only when every accepted CLI reads it", () => {
  it("follows MIN_CLI_VERSION", () => {
    expect(writesContextValueV3("1.6.9")).toBe(false);
    expect(writesContextValueV3(SIGNED_SHARES_CLI_VERSION)).toBe(true);
    expect(writesContextValueV3("2.0.0")).toBe(true);
    expect(writesContextValueV3()).toBe(compareVersions(MIN_CLI_VERSION, SIGNED_SHARES_CLI_VERSION) >= 0);
  });

  it("is on: the API accepts only CLIs that sign shares and read version 3", () => {
    expect(compareVersions(MIN_CLI_VERSION, SIGNED_SHARES_CLI_VERSION)).toBeGreaterThanOrEqual(0);
    expect(writesContextValueV3()).toBe(true);
  });
});
