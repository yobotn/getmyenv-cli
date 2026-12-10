import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getConfigDir, writeProjectMeta } from "./fs.js";
import { syncTemplateFile, templateFilePath } from "./template-file.js";

const isWin = process.platform === "win32";
const dirs: string[] = [];
const savedConfig = process.env.GETMYENV_CONFIG_DIR;

function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "getmyenv-link-"));
  dirs.push(dir);
  return dir;
}

/** A symlink, or null when this account may not make one. */
function link(target: string, at: string, type?: "dir" | "junction"): boolean {
  try {
    fs.symlinkSync(target, at, type);
    return true;
  } catch {
    return false;
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  if (savedConfig === undefined) delete process.env.GETMYENV_CONFIG_DIR;
  else process.env.GETMYENV_CONFIG_DIR = savedConfig;
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("files the CLI writes are never written through a symlink", () => {
  it("project.json", () => {
    const dir = tmp();
    fs.mkdirSync(path.join(dir, ".git"));
    fs.mkdirSync(path.join(dir, ".getmyenv"));
    const target = path.join(tmp(), "elsewhere.json");
    fs.writeFileSync(target, "{}\n");
    if (!link(target, path.join(dir, ".getmyenv", "project.json"))) return;
    expect(() => writeProjectMeta({ projectId: "1", projectName: "App" }, dir)).toThrow(/symlink/);
    expect(fs.readFileSync(target, "utf8")).toBe("{}\n");
  });

  it("template.json, even when the file it points to is a valid template", () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const other = tmp();
    fs.mkdirSync(path.join(other, ".git"));
    expect(syncTemplateFile(["A"], "App", other)).toBe("written");
    const target = templateFilePath(other);
    const before = fs.readFileSync(target, "utf8");
    const dir = tmp();
    fs.mkdirSync(path.join(dir, ".git"));
    fs.mkdirSync(path.join(dir, ".getmyenv"));
    if (!link(target, templateFilePath(dir))) return;
    expect(syncTemplateFile(["A", "B"], "App", dir)).toBe("skipped");
    expect(fs.readFileSync(target, "utf8")).toBe(before);
  });
});

describe("the config folder", () => {
  it("is refused when it is a symlink or junction", () => {
    const real = tmp();
    const at = path.join(tmp(), "getmyenv");
    if (!link(real, at, isWin ? "junction" : "dir")) return;
    process.env.GETMYENV_CONFIG_DIR = at;
    expect(() => getConfigDir()).toThrow(/symlink/);
  });

  it.skipIf(isWin)("is refused when other users can write to it", () => {
    const dir = path.join(tmp(), "getmyenv");
    fs.mkdirSync(dir);
    fs.chmodSync(dir, 0o777);
    process.env.GETMYENV_CONFIG_DIR = dir;
    expect(() => getConfigDir()).toThrow(/other users can write/);
  });
});
