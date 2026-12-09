import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ensureGitignoreHas, ensureGitignoreHasEnv, warnIfNotIgnored } from "./fs.js";

const hasGit = spawnSync("git", ["--version"], { stdio: "ignore" }).status === 0;

function gitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "getmyenv-gi-"));
  spawnSync("git", ["init", "-q"], { cwd: dir, stdio: "ignore" });
  return dir;
}

describe(".gitignore safety", () => {
  const dirs: string[] = [];
  afterEach(() => {
    vi.restoreAllMocks();
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it("never writes through a symlinked .gitignore", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "getmyenv-gi-"));
    dirs.push(dir);
    fs.mkdirSync(path.join(dir, ".git"));
    const target = path.join(dir, "elsewhere.txt");
    fs.writeFileSync(target, "keep\n");
    try {
      fs.symlinkSync(target, path.join(dir, ".gitignore"));
    } catch {
      return; // No symlink rights on this Windows account.
    }
    expect(() => ensureGitignoreHasEnv(dir)).toThrow(/symlink/);
    expect(fs.readFileSync(target, "utf8")).toBe("keep\n");
  });

  it.skipIf(!hasGit)("warns when a later line un-ignores token.json", () => {
    const dir = gitRepo();
    dirs.push(dir);
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    fs.writeFileSync(path.join(dir, ".gitignore"), ".getmyenv/token.json\n!.getmyenv/token.json\n");
    // Our line is present, so nothing is added; git still sees the negation.
    expect(warnIfNotIgnored(dir, [".getmyenv/token.json"])).toEqual([".getmyenv/token.json"]);
    ensureGitignoreHasEnv(dir);
    expect(warn.mock.calls.some((c) => String(c[0]).includes(".getmyenv/token.json"))).toBe(true);
  });

  it.skipIf(!hasGit)("says nothing when every file is ignored", () => {
    const dir = gitRepo();
    dirs.push(dir);
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    ensureGitignoreHasEnv(dir);
    expect(warn).not.toHaveBeenCalled();
  });

  it("says nothing outside a git repository", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "getmyenv-gi-"));
    dirs.push(dir);
    expect(warnIfNotIgnored(dir, [".getmyenv/token.json"])).toEqual([]);
  });

  it("adds a backup file in the project to .gitignore", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "getmyenv-gi-"));
    dirs.push(dir);
    fs.mkdirSync(path.join(dir, ".git"));
    ensureGitignoreHas(path.join(dir, "app.getmyenv-backup"), dir);
    expect(fs.readFileSync(path.join(dir, ".gitignore"), "utf8").split(/\r?\n/)).toContain("app.getmyenv-backup");
  });
});
