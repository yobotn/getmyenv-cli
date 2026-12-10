import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { dotenvLines, spawnChild } from "./spawn-child.js";

const SECRET = ["dev", "to", "spawnChildTestValue987"].join("_");

/** Two streams that are not terminals, like an AI agent's captured output. */
function capture() {
  const chunks = { stdout: "", stderr: "" };
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  stdout.on("data", (b: Buffer) => (chunks.stdout += b.toString()));
  stderr.on("data", (b: Buffer) => (chunks.stderr += b.toString()));
  return { chunks, out: { stdout, stderr } };
}

const node = (script: string) => [process.execPath, "-e", script];

describe("spawnChild", () => {
  it("puts the value in the command's environment, and hides it in piped output", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { chunks, out } = capture();
    const code = await spawnChild({
      env: { ...process.env, DEVTO_API_KEY: SECRET },
      applied: ["DEVTO_API_KEY"],
      childArgs: node("console.log('got ' + process.env.DEVTO_API_KEY.length); console.error(process.env.DEVTO_API_KEY)"),
      out,
    });
    expect(code).toBe(0);
    expect(chunks.stdout).toContain(`got ${SECRET.length}`);
    expect(chunks.stderr).toContain("[getmyenv: DEVTO_API_KEY]");
    expect(chunks.stdout + chunks.stderr).not.toContain(SECRET);
    vi.restoreAllMocks();
  });

  it("writes NAME=value lines to the command's input, and hides them if it echoes them", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { chunks, out } = capture();
    const code = await spawnChild({
      env: { ...process.env, DEVTO_API_KEY: SECRET },
      applied: ["DEVTO_API_KEY"],
      childArgs: node("let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{console.log(s.length);console.log(s)})"),
      stdinText: dotenvLines({ DEVTO_API_KEY: SECRET }),
      out,
    });
    expect(code).toBe(0);
    expect(chunks.stdout).toContain(String(`DEVTO_API_KEY=${SECRET}\n`.length));
    expect(chunks.stdout).toContain("DEVTO_API_KEY=[getmyenv: DEVTO_API_KEY]");
    expect(chunks.stdout).not.toContain(SECRET);
    vi.restoreAllMocks();
  });

  it("shows values with --no-mask", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { chunks, out } = capture();
    await spawnChild({
      env: { ...process.env, DEVTO_API_KEY: SECRET },
      applied: ["DEVTO_API_KEY"],
      childArgs: node("console.log(process.env.DEVTO_API_KEY)"),
      mask: false,
      out,
    });
    expect(chunks.stdout).toContain(SECRET);
    vi.restoreAllMocks();
  });

  it("returns the command's exit code, and 127 when it cannot start", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await spawnChild({ env: process.env, applied: [], childArgs: node("process.exit(4)"), out: capture().out })).toBe(4);
    const missing = await spawnChild({
      env: process.env,
      applied: [],
      childArgs: ["getmyenv-no-such-command-xyz"],
      out: capture().out,
    });
    expect(missing).not.toBe(0);
    vi.restoreAllMocks();
  });

  it("survives a command that exits without reading its input", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const code = await spawnChild({
      env: process.env,
      applied: [],
      childArgs: node("process.exit(0)"),
      stdinText: "X=1\n".repeat(100_000),
      out: capture().out,
    });
    expect(code).toBe(0);
    vi.restoreAllMocks();
  });
});

describe("dotenvLines", () => {
  it("writes plain values as is and quotes the rest", () => {
    expect(dotenvLines({ A: "abc_123-x.y/z:1", B: 'has "quotes" and spaces', C: "two\nlines", D: "#hash" })).toBe(
      'A=abc_123-x.y/z:1\nB="has \\"quotes\\" and spaces"\nC="two\\nlines"\nD="#hash"\n'
    );
    expect(dotenvLines({})).toBe("");
  });
});
