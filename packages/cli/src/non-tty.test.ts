import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/bin.js");
const tempDirs: string[] = [];
/**
 * A CLI that waits on stdin never exits, so any finite cap catches the hang.
 * Cold start is about 2.5s on Windows and several times that while the whole
 * suite runs in parallel, so the cap leaves room for a loaded machine.
 */
const HANG_MS = 30_000;
const TEST_MS = HANG_MS + 10_000;

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** Run the built CLI with a piped stdin that never sends data or closes. */
function runCli(
  args: string[],
  prepare?: (cwd: string) => void
): Promise<{ code: number | null; out: string; timedOut: boolean }> {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "getmyenv-nontty-"));
  tempDirs.push(cwd);
  // A repo root of its own, so the CLI never walks up into another .getmyenv folder.
  fs.mkdirSync(path.join(cwd, ".git"));
  prepare?.(cwd);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GETMYENV_CONFIG_DIR: path.join(cwd, ".config"),
    GETMYENV_SKIP_UPDATE: "1",
    GETMYENV_API_URL: "http://127.0.0.1:9",
  };
  delete env.GETMYENV_TOKEN;
  delete env.FORCE_COLOR;
  delete env.NO_COLOR;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += String(d)));
    child.stderr.on("data", (d) => (out += String(d)));
    const timer = setTimeout(() => {
      child.kill();
      resolve({ code: null, out, timedOut: true });
    }, HANG_MS);
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, out, timedOut: false });
    });
  });
}

describe.skipIf(!fs.existsSync(BIN))("non-TTY", () => {
  it("bare getmyenv prints next steps and exits 1 without reading stdin", async () => {
    const r = await runCli([]);
    expect(r.timedOut).toBe(false);
    expect(r.code).toBe(1);
    expect(r.out).toContain("This folder is not linked");
  }, TEST_MS);

  it("a clone with project.json names its project instead of saying not linked", async () => {
    const r = await runCli(["status"], (cwd) => {
      fs.mkdirSync(path.join(cwd, ".getmyenv"));
      fs.writeFileSync(path.join(cwd, ".getmyenv", "project.json"), JSON.stringify({ projectId: "p1", projectName: "Acme" }));
      fs.writeFileSync(path.join(cwd, ".getmyenv", "template.json"), JSON.stringify({ version: 1, keys: [] }));
    });
    expect(r.code).toBe(1);
    expect(r.out).toContain("This folder belongs to Acme, but this machine has no token for it.");
    expect(r.out).toContain("npx getmyenv guest");
    expect(r.out).not.toContain("not linked");
  }, TEST_MS);

  it("a broken token.json says so instead of reading as not linked", async () => {
    const r = await runCli(["status"], (cwd) => {
      fs.mkdirSync(path.join(cwd, ".getmyenv"));
      fs.writeFileSync(path.join(cwd, ".getmyenv", "token.json"), "{ not json");
    });
    expect(r.code).toBe(1);
    expect(r.out).toContain(".getmyenv/token.json is not valid JSON.");
  }, TEST_MS);

  it("commander errors carry the getmyenv prefix and point to the command's help", async () => {
    const r = await runCli(["ls", "--nope"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("getmyenv: unknown option '--nope'");
    expect(r.out).toContain("See: npx getmyenv ls --help");
    expect(r.out).not.toContain("error: unknown option");
  }, TEST_MS);

  it("piped output has no color codes", async () => {
    const r = await runCli(["unlink", "--yes"]);
    expect(r.out).not.toContain("\u001b[");
  }, TEST_MS);

  it("run without a token fails fast with next steps", async () => {
    const r = await runCli(["run", "--", "node", "-v"]);
    expect(r.timedOut).toBe(false);
    expect(r.code).toBe(1);
    expect(r.out).toContain("npx getmyenv");
  }, TEST_MS);

  it("handoff refuses without a terminal, before contacting the server", async () => {
    const r = await runCli(["handoff", "API_KEY"]);
    expect(r.timedOut).toBe(false);
    expect(r.code).toBe(1);
    expect(r.out).toContain("handoff needs a terminal");
    expect(r.out).not.toContain("Could not reach");
  }, TEST_MS);

  it("grant refuses without a terminal, before contacting the server", async () => {
    const r = await runCli(["grant", "API_KEY", "--for", "15m"]);
    expect(r.timedOut).toBe(false);
    expect(r.code).toBe(1);
    expect(r.out).toContain("grant needs a terminal, so an AI agent cannot grant itself");
    expect(r.out).not.toContain("Could not reach");
  }, TEST_MS);

  it("unknown commands fail", async () => {
    const r = await runCli(["nope"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain('Unknown command "nope"');
  }, TEST_MS);
});
