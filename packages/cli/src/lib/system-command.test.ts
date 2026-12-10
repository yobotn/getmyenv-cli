import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { findOnPath, gitCommand, systemTool, windowsRoot } from "./system-command.js";
import { isTrackedByGit } from "./credentials.js";
import { restrictToOwner } from "./private-file.js";
import { clipboardCommands } from "./clipboard.js";
import { browserCommand } from "./authorize.js";

const isWin = process.platform === "win32";
const dirs: string[] = [];
const startCwd = process.cwd();

function tempDir(): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "getmyenv-exe-")));
  dirs.push(dir);
  return dir;
}

/**
 * Plant a program under another name. A copy of cmd.exe with no input exits 0
 * whatever its arguments, so a planted git.exe reads every file as tracked.
 */
function plant(dir: string, name: string, from: "cmd" | "whoami"): void {
  fs.copyFileSync(path.join(windowsRoot(), "System32", `${from}.exe`), path.join(dir, name));
}

// Some shells set this, which hides the problem: Windows then skips the folder.
const noCwdSearch = process.env.NoDefaultCurrentDirectoryInExePath;
beforeAll(() => {
  delete process.env.NoDefaultCurrentDirectoryInExePath;
});
afterAll(() => {
  if (noCwdSearch !== undefined) process.env.NoDefaultCurrentDirectoryInExePath = noCwdSearch;
});

afterEach(() => {
  process.chdir(startCwd);
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("systemTool", () => {
  it("gives full paths under the Windows folder on Windows", () => {
    const env = { SystemRoot: "C:\\Windows" };
    expect(systemTool("icacls", "win32", env)).toBe("C:\\Windows\\System32\\icacls.exe");
    expect(systemTool("taskkill", "win32", env)).toBe("C:\\Windows\\System32\\taskkill.exe");
    expect(systemTool("rundll32", "win32", env)).toBe("C:\\Windows\\System32\\rundll32.exe");
    expect(systemTool("powershell", "win32", env)).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
  });

  it("ignores a relative or network SystemRoot", () => {
    expect(systemTool("icacls", "win32", { SystemRoot: "evil" })).toBe("C:\\Windows\\System32\\icacls.exe");
    expect(systemTool("icacls", "win32", { SystemRoot: "\\\\host\\share" })).toBe("C:\\Windows\\System32\\icacls.exe");
  });

  it("keeps bare names elsewhere, where spawn searches PATH only", () => {
    expect(systemTool("icacls", "linux")).toBe("icacls");
  });

  it.skipIf(!isWin)("every Windows tool exists at its path", () => {
    for (const tool of ["icacls", "taskkill", "rundll32", "powershell", "cmd"] as const) {
      expect(fs.existsSync(systemTool(tool))).toBe(true);
    }
  });

  it("the clipboard and browser commands use them", () => {
    expect(clipboardCommands("win32")[0]![0]).toMatch(/[\\/]WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/i);
    expect(browserCommand("https://getmyenv.com", "win32")!.cmd).toMatch(/[\\/]System32[\\/]rundll32\.exe$/i);
  });
});

describe("findOnPath", () => {
  it("skips relative PATH entries and the folders it works in", () => {
    const bin = tempDir();
    const project = tempDir();
    const exe = isWin ? "tool.exe" : "tool";
    for (const d of [bin, project]) {
      fs.writeFileSync(path.join(d, exe), "");
      fs.chmodSync(path.join(d, exe), 0o755);
    }
    const sep = isWin ? ";" : ":";
    const env = { PATH: [".", "", project, path.join(project, "."), bin].join(sep), PATHEXT: ".EXE" };
    expect(findOnPath("tool", { cwd: project, env })).toBe(path.join(bin, exe));
    expect(findOnPath("tool", { cwd: project, env: { PATH: project, PATHEXT: ".EXE" } })).toBeNull();
  });

  it("skips a PATH entry inside the project, such as node_modules/.bin", () => {
    const project = tempDir();
    const inner = path.join(project, "node_modules", ".bin");
    fs.mkdirSync(inner, { recursive: true });
    const exe = isWin ? "tool.exe" : "tool";
    fs.writeFileSync(path.join(inner, exe), "");
    fs.chmodSync(path.join(inner, exe), 0o755);
    expect(findOnPath("tool", { cwd: project, env: { PATH: inner, PATHEXT: ".EXE" } })).toBeNull();
  });

  it("on Windows takes only .exe and .com, never a .cmd spawn cannot start", () => {
    const bin = tempDir();
    fs.writeFileSync(path.join(bin, "tool.cmd"), "@echo off");
    expect(findOnPath("tool", { platform: "win32", env: { PATH: bin, PATHEXT: ".COM;.EXE;.BAT;.CMD" } })).toBeNull();
  });
});

describe.skipIf(!isWin)("a program planted in the project folder", () => {
  it("git is never taken from the folder it runs in", () => {
    const project = tempDir();
    plant(project, "git.exe", "cmd");
    const git = gitCommand(project);
    expect(git).not.toBeNull();
    expect(path.dirname(git!).toLowerCase()).not.toBe(project.toLowerCase());
    const out = execFileSync(git!, ["--version"], { cwd: project }).toString();
    expect(out).toMatch(/^git version/);
  });

  it("the committed-file check runs the real git, not a planted one", () => {
    const project = tempDir();
    plant(project, "git.exe", "cmd");
    fs.mkdirSync(path.join(project, ".getmyenv"));
    const file = path.join(project, ".getmyenv", "token.json");
    fs.writeFileSync(file, "{}");
    // The planted git.exe exits 0 for anything, which reads as "tracked".
    expect(isTrackedByGit(file, project)).toBe(false);
  });

  it("icacls runs from the Windows folder when the current folder has its own", () => {
    const project = tempDir();
    plant(project, "icacls.exe", "whoami");
    const file = path.join(project, "token.json");
    fs.writeFileSync(file, "{}");
    process.chdir(project);
    restrictToOwner(file);
    const acl = spawnSync(systemTool("icacls"), [file]).stdout.toString();
    expect(acl).not.toContain("(I)");
  });
});
