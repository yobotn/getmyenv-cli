import { describe, expect, it } from "vitest";
import { HANDOFF_PIN_LENGTH } from "@getmyenv/crypto";
import { HANDOFF_PIN_DIGITS } from "@getmyenv/shared";

describe("handoff PIN length", () => {
  it("is the same in crypto and in shared", () => {
    expect(HANDOFF_PIN_DIGITS).toBe(HANDOFF_PIN_LENGTH);
  });
});
