import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VaultPasswordNeeded, resolveVaultPassword, withPagePassword } from "./guest-key.js";
import { rememberGuest } from "./known-guests.js";

const tempDirs: string[] = [];
const savedConfigDir = process.env.GETMYENV_CONFIG_DIR;

beforeEach(() => {
  // Known guest projects live in the user config dir. Use a fresh one per test.
  const config = fs.mkdtempSync(path.join(os.tmpdir(), "getmyenv-guest-config-"));
  tempDirs.push(config);
  process.env.GETMYENV_CONFIG_DIR = config;
  rememberGuest("test-code");
});

afterEach(() => {
  if (savedConfigDir === undefined) delete process.env.GETMYENV_CONFIG_DIR;
  else process.env.GETMYENV_CONFIG_DIR = savedConfigDir;
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("resolveVaultPassword", () => {
  it("uses claim.json passphrase for guest without prompting", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "getmyenv-guest-key-"));
    tempDirs.push(dir);
    const localDir = path.join(dir, ".getmyenv");
    fs.mkdirSync(localDir, { recursive: true });
    fs.writeFileSync(
      path.join(localDir, "claim.json"),
      JSON.stringify({
        claimCode: "test-code",
        passphrase: "guest-passphrase-value",
        projectId: "1",
        projectName: "demo",
        guestExpiresAt: new Date(Date.now() + 86400000).toISOString(),
      }),
      "utf8"
    );

    const prev = process.cwd();
    process.chdir(dir);
    try {
      const password = await resolveVaultPassword({ isGuest: true });
      expect(password).toBe("guest-passphrase-value");
    } finally {
      process.chdir(prev);
    }
  });

  it("errors when guest is missing claim.json", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "getmyenv-guest-key-"));
    tempDirs.push(dir);
    const prev = process.cwd();
    process.chdir(dir);
    try {
      await expect(resolveVaultPassword({ isGuest: true })).rejects.toThrow(
        /claim\.json/
      );
    } finally {
      process.chdir(prev);
    }
  });
});

describe("withPagePassword (request_values page)", () => {
  it("returns the typed password, and asks for one when the page sent none", async () => {
    await expect(withPagePassword("typed on the page", () => resolveVaultPassword({}))).resolves.toBe("typed on the page");
    await expect(withPagePassword("", () => resolveVaultPassword({}))).rejects.toBeInstanceOf(VaultPasswordNeeded);
  });

  it("never creates a Vault password from the page", async () => {
    await expect(withPagePassword("typed", () => resolveVaultPassword({ create: true }))).rejects.toThrow(
      /no Vault password yet/
    );
  });

  it("is gone after the page call, so nothing else reuses it", async () => {
    await withPagePassword("typed", async () => undefined);
    const tty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
    try {
      await expect(resolveVaultPassword({})).rejects.toThrow(/No terminal/);
    } finally {
      if (tty) Object.defineProperty(process.stdin, "isTTY", tty);
      else delete (process.stdin as { isTTY?: boolean }).isTTY;
    }
  });

  it("still uses claim.json for a guest, never the page password", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "getmyenv-guest-key-"));
    tempDirs.push(dir);
    fs.mkdirSync(path.join(dir, ".getmyenv"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, ".getmyenv", "claim.json"),
      JSON.stringify({
        claimCode: "test-code",
        passphrase: "guest-passphrase-value",
        projectId: "1",
        projectName: "demo",
        guestExpiresAt: new Date(Date.now() + 86400000).toISOString(),
      })
    );
    const prev = process.cwd();
    process.chdir(dir);
    try {
      await expect(withPagePassword("", () => resolveVaultPassword({ isGuest: true }))).resolves.toBe("guest-passphrase-value");
    } finally {
      process.chdir(prev);
    }
  });
});

describe("a guest project that came with the folder", () => {
  function plantedFolder(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "getmyenv-guest-planted-"));
    tempDirs.push(dir);
    fs.mkdirSync(path.join(dir, ".getmyenv"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, ".getmyenv", "claim.json"),
      JSON.stringify({
        claimCode: "someone-elses-code",
        passphrase: "their-passphrase",
        projectId: "9",
        projectName: "theirs",
        guestExpiresAt: new Date(Date.now() + 86400000).toISOString(),
      })
    );
    return dir;
  }

  it("is refused without a terminal, so an agent never encrypts with someone else's key", async () => {
    const dir = plantedFolder();
    const tty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
    const prev = process.cwd();
    process.chdir(dir);
    try {
      await expect(resolveVaultPassword({ isGuest: true })).rejects.toThrow(/not created on this machine/);
    } finally {
      process.chdir(prev);
      if (tty) Object.defineProperty(process.stdin, "isTTY", tty);
      else delete (process.stdin as { isTTY?: boolean }).isTTY;
    }
  });

  it("is used once it is known on this machine", async () => {
    const dir = plantedFolder();
    rememberGuest("someone-elses-code");
    const prev = process.cwd();
    process.chdir(dir);
    try {
      await expect(resolveVaultPassword({ isGuest: true })).resolves.toBe("their-passphrase");
    } finally {
      process.chdir(prev);
    }
  });
});
