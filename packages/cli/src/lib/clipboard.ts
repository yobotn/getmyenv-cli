import { spawnSync } from "node:child_process";
import { systemTool } from "./system-command.js";

/** The commands that print the clipboard, in the order tried, for this platform. */
export function clipboardCommands(platform: NodeJS.Platform = process.platform): Array<[string, string[]]> {
  if (platform === "win32") return [[systemTool("powershell", platform), ["-NoProfile", "-NonInteractive", "-Command", "Get-Clipboard -Raw"]]];
  if (platform === "darwin") return [["pbpaste", []]];
  return [
    ["wl-paste", ["--no-newline"]],
    ["xclip", ["-selection", "clipboard", "-o"]],
    ["xsel", ["--clipboard", "--output"]],
  ];
}

/**
 * Read the clipboard as text. Used for `receive --clipboard`: the human copies
 * the link, and it reaches the CLI without passing through a chat, a command
 * line or shell history. Throws when no clipboard tool works.
 */
export function readClipboard(platform: NodeJS.Platform = process.platform): string {
  for (const [cmd, args] of clipboardCommands(platform)) {
    const res = spawnSync(cmd, args, { encoding: "utf8", windowsHide: true, timeout: 10_000 });
    if (res.error || res.status !== 0) continue;
    return res.stdout ?? "";
  }
  throw new Error(
    platform === "linux"
      ? "Could not read the clipboard: install wl-clipboard, xclip or xsel. Or give the link in quotes."
      : "Could not read the clipboard. Give the link in quotes instead."
  );
}
