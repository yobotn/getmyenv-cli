import fs from "node:fs";
import path from "node:path";

/**
 * The folders the CLI may search for project files, from `from` up to the
 * project root: the nearest folder with `.git`, or without git the nearest
 * with `package.json`, or `from` alone. Never above it, so a file planted
 * higher up (C:\node_modules, /tmp) is never picked up.
 */
export function projectSearchDirs(from: string): string[] {
  const start = path.resolve(from);
  const dirs: string[] = [];
  let packageRoot: number | null = null;
  let dir = start;
  for (;;) {
    dirs.push(dir);
    if (fs.existsSync(path.join(dir, ".git"))) return dirs;
    if (packageRoot === null && fs.existsSync(path.join(dir, "package.json"))) packageRoot = dirs.length;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return dirs.slice(0, packageRoot ?? 1);
}
