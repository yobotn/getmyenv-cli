import { describe, expect, it } from "vitest";
import {
  machineProofSchema,
  projectNameSchema,
  tokenLabelSchema,
  updateProjectSchema,
} from "./schemas.js";
import { templateInputSchema } from "./templates.js";

const ESC_CLEAR = "Acme\u001b[2J\u001b[1;1H";
const C1_CSI = "Acme\u009b31m";
const BAD = [ESC_CLEAR, C1_CSI, "a\u0000b", "a\rb", "a\nb", "a\u007fb", "a\u0007"];

describe("free-text names never hold control characters", () => {
  it("project names", () => {
    for (const bad of BAD) {
      expect(projectNameSchema.safeParse(bad).success).toBe(false);
      expect(updateProjectSchema.safeParse({ name: bad }).success).toBe(false);
    }
    expect(projectNameSchema.safeParse("Acme API (staging) ü 日本").success).toBe(true);
  });

  it("token labels", () => {
    for (const bad of BAD) expect(tokenLabelSchema.safeParse(bad).success).toBe(false);
    expect(tokenLabelSchema.safeParse("laptop").success).toBe(true);
  });

  it("machine labels", () => {
    const proof = { publicKey: "x".repeat(44), signature: "s", timestamp: "1" };
    for (const bad of BAD) expect(machineProofSchema.safeParse({ ...proof, label: bad }).success).toBe(false);
    expect(machineProofSchema.safeParse({ ...proof, label: "dev@laptop" }).success).toBe(true);
  });

  it("template names, and descriptions apart from line breaks and tabs", () => {
    expect(templateInputSchema.safeParse({ name: ESC_CLEAR, keys: [{ name: "A" }] }).success).toBe(false);
    expect(templateInputSchema.safeParse({ name: "ok", description: C1_CSI, keys: [{ name: "A" }] }).success).toBe(false);
    expect(templateInputSchema.safeParse({ name: "ok", description: "one\ntwo\tthree", keys: [{ name: "A" }] }).success).toBe(true);
  });
});
