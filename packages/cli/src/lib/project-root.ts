import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isSharedFolder } from "./fs.js";

function isHome(dir: string): boolean {
  const home = path.resolve(os.homedir());
  return process.platform === "win32" ? dir.toLowerCase() === home.toLowerCase() : dir === home;
}

/**
 * The folders the CLI may search for project files, from `from` up to the
 * project root: the nearest folder with `package.json` or `.git`, whichever
 * comes first. A `.git` in the home folder, a drive or filesystem root or the
 * temp folder does not count, nor a `package.json` in a shared folder, and the
 * search never goes above the home folder. Without a project root, `from` alone. So a file planted higher up (C:\node_modules,
 * /tmp) is never picked up.
 */
export function projectSearchDirs(from: string): string[] {
  const start = path.resolve(from);
  const dirs: string[] = [];
  let dir = start;
  for (;;) {
    dirs.push(dir);
    const shared = isSharedFolder(dir);
    if (!shared && fs.existsSync(path.join(dir, "package.json"))) return dirs;
    if (!shared && !isHome(dir) && fs.existsSync(path.join(dir, ".git"))) return dirs;
    // Never above the home folder.
    if (isHome(dir)) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return [start];
}
