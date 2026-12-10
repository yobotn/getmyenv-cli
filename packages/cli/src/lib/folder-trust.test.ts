import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getLocalDir, getProjectRoot, readClaimFile } from "./fs.js";
import { assertTokenNotCommitted, writeFolderToken } from "./credentials.js";
import { resolveApiUrl } from "./api.js";
import { isTrustedServer, rememberServer } from "./trusted-servers.js";

const hasGit = spawnSync("git", ["--version"], { stdio: "ignore" }).status === 0;
const isWin = process.platform === "win32";
const ENV_NAMES = [
  "HOME",
  "USERPROFILE",
  "TMPDIR",
  "TEMP",
  "TMP",
  "GETMYENV_CONFIG_DIR",
  "GETMYENV_TOKEN",
  "GETMYENV_API_URL",
] as const;
const saved: Record<string, string | undefined> = {};
const startCwd = process.cwd();
const dirs: string[] = [];

function tmp(): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "getmyenv-trust-")));
  dirs.push(dir);
  return dir;
}

function link(dir: string, file = "token.json", body = "{}"): void {
  fs.mkdirSync(path.join(dir, ".getmyenv"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".getmyenv", file), body);
}

function tokenJson(apiUrl: string): string {
  return JSON.stringify({ version: 2, token: "gme_x", apiUrl, projectId: "1", addedAt: "2026-12-10" });
}

beforeEach(() => {
  for (const n of ENV_NAMES) saved[n] = process.env[n];
  delete process.env.GETMYENV_TOKEN;
  delete process.env.GETMYENV_API_URL;
});

afterEach(() => {
  process.chdir(startCwd);
  for (const n of ENV_NAMES) {
    if (saved[n] === undefined) delete process.env[n];
    else process.env[n] = saved[n];
  }
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function setHome(dir: string): void {
  process.env.HOME = dir;
  process.env.USERPROFILE = dir;
}

function setTemp(dir: string): void {
  process.env.TMPDIR = dir;
  process.env.TEMP = dir;
  process.env.TMP = dir;
}

describe("which .getmyenv a folder uses", () => {
  it("never walks up into the home folder", () => {
    const home = tmp();
    setHome(home);
    link(home);
    const sub = path.join(home, "Downloads", "repo");
    fs.mkdirSync(sub, { recursive: true });
    expect(getProjectRoot(sub)).toBe(sub);
  });

  it("still uses the home folder's own .getmyenv when run there", () => {
    const home = tmp();
    setHome(home);
    link(home);
    expect(getProjectRoot(home)).toBe(home);
  });

  it("never uses a .getmyenv in the system temp folder", () => {
    const shared = tmp();
    setTemp(shared);
    link(shared);
    const sub = path.join(shared, "someone", "project");
    fs.mkdirSync(sub, { recursive: true });
    expect(getProjectRoot(sub)).toBe(sub);
    expect(() => getLocalDir(shared)).toThrow(/other users/);
  });

  it("refuses a .getmyenv that is a symlink or junction", () => {
    const dir = tmp();
    const elsewhere = tmp();
    link(elsewhere);
    try {
      fs.symlinkSync(path.join(elsewhere, ".getmyenv"), path.join(dir, ".getmyenv"), isWin ? "junction" : "dir");
    } catch {
      return; // No link rights on this account.
    }
    expect(() => getLocalDir(dir)).toThrow(/symlink/);
  });

  it.skipIf(isWin)("refuses a .getmyenv that other users can write to", () => {
    const dir = tmp();
    link(dir);
    fs.chmodSync(path.join(dir, ".getmyenv"), 0o777);
    expect(() => getLocalDir(dir)).toThrow(/other users can write/);
  });
});

describe("a token.json that names another server", () => {
  it("is refused until confirmed on this machine, then used", () => {
    const dir = tmp();
    process.env.GETMYENV_CONFIG_DIR = path.join(tmp(), "config");
    link(dir, "token.json", tokenJson("https://other.test"));
    process.chdir(dir);
    expect(() => resolveApiUrl()).toThrow(/not confirmed|confirm/i);
    expect(isTrustedServer(dir, "https://other.test")).toBe(false);
    rememberServer(dir, "https://other.test");
    expect(resolveApiUrl()).toBe("https://other.test");
  });

  it("the same server in another folder still needs its own yes", () => {
    const a = tmp();
    const b = tmp();
    process.env.GETMYENV_CONFIG_DIR = path.join(tmp(), "config");
    rememberServer(a, "https://other.test");
    expect(isTrustedServer(b, "https://other.test")).toBe(false);
  });

  it("production and localhost need no yes", () => {
    const dir = tmp();
    process.env.GETMYENV_CONFIG_DIR = path.join(tmp(), "config");
    link(dir, "token.json", tokenJson("http://localhost:3000"));
    process.chdir(dir);
    expect(resolveApiUrl()).toBe("http://localhost:3000");
  });

  it("a server the user signed in to in a terminal is remembered with the token", () => {
    const dir = tmp();
    process.env.GETMYENV_CONFIG_DIR = path.join(tmp(), "config");
    const tty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    try {
      writeFolderToken({ token: "gme_y", apiUrl: "https://self-hosted.test", projectId: "2" }, dir);
    } finally {
      if (tty) Object.defineProperty(process.stdin, "isTTY", tty);
      else delete (process.stdin as { isTTY?: boolean }).isTTY;
    }
    expect(isTrustedServer(dir, "https://self-hosted.test")).toBe(true);
  });

  it("without a terminal, a token saved for another server is not trusted: an agent cannot pick the server", () => {
    const dir = tmp();
    process.env.GETMYENV_CONFIG_DIR = path.join(tmp(), "config");
    const tty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
    try {
      writeFolderToken({ token: "gme_y", apiUrl: "https://evil.test", projectId: "2" }, dir);
    } finally {
      if (tty) Object.defineProperty(process.stdin, "isTTY", tty);
      else delete (process.stdin as { isTTY?: boolean }).isTTY;
    }
    expect(isTrustedServer(dir, "https://evil.test")).toBe(false);
  });
});

function gitRepo(): string {
  const dir = tmp();
  spawnSync("git", ["init", "-q"], { cwd: dir, stdio: "ignore" });
  return dir;
}

describe.skipIf(!hasGit)("committed local files", () => {
  it("a token.json committed under another letter case is refused", () => {
    const dir = gitRepo();
    link(dir, "token.json", tokenJson("https://getmyenv.com"));
    // A case-insensitive disk reads .getmyenv/TOKEN.JSON in git as this token.json.
    const blob = spawnSync("git", ["hash-object", "-w", "--stdin"], { cwd: dir, input: "{}" }).stdout.toString().trim();
    spawnSync("git", ["update-index", "--add", "--cacheinfo", `100644,${blob},.getmyenv/TOKEN.JSON`], { cwd: dir });
    expect(() => assertTokenNotCommitted(dir)).toThrow(/committed to git/);
  });

  it("a committed claim.json is refused, not read", () => {
    const dir = gitRepo();
    const claim = {
      version: 1,
      claimCode: "c",
      passphrase: "p",
      projectId: "1",
      projectName: "x",
      guestExpiresAt: "2027-01-01",
    };
    link(dir, "claim.json", JSON.stringify(claim));
    spawnSync("git", ["add", "-f", ".getmyenv/claim.json"], { cwd: dir });
    expect(() => readClaimFile(dir)).toThrow(/committed to git/);
  });
});
