import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  base64ToBytes,
  createUserKeys,
  generateContextKey,
  generateKeypair,
  openSealedKey,
  sealContextKey,
  sealKeyProof,
  unwrapPrivateKey,
} from "@getmyenv/crypto";
import type { Linked } from "./bootstrap.js";
import {
  keychainAccount,
  readCachedContextKey,
  setKeyringForTests,
  storeCachedContextKeys,
  type KeyringFactory,
} from "./keychain.js";
import type { VaultContext, VaultInfo } from "./vault.js";

const resolveVaultPassword = vi.fn(async (..._args: unknown[]): Promise<string> => {
  throw new Error("PASSWORD_PROMPT");
});
vi.mock("./guest-key.js", () => ({ resolveVaultPassword }));

const { VaultKeyMismatch, VaultUnlockFailed, contextKey, forgetUnlockedKeys, writeKey } = await import("./vault.js");

const API_URL = "https://getmyenv.com";
const PROJECT_ID = "42";
const ACCOUNT = keychainAccount(API_URL, PROJECT_ID);
const KEY = new Uint8Array(32).fill(7);

function memoryKeyring(): KeyringFactory {
  const store = new Map<string, string>();
  return (service, account) => {
    const id = `${service}/${account}`;
    return {
      getPassword: () => store.get(id) ?? null,
      setPassword: (p) => void store.set(id, p),
      deletePassword: () => store.delete(id),
    };
  };
}

function sealed(tag: string): VaultContext["sealedKey"] {
  return { tag } as unknown as VaultContext["sealedKey"];
}

function vaultWith(ctx: Partial<VaultContext> & { id: number }, holder: VaultInfo["holder"] = "user"): VaultInfo {
  return {
    holder,
    publicKey: "pk",
    wrappedPrivateKey: { stub: true } as unknown as VaultInfo["wrappedPrivateKey"],
    contexts: [
      { slug: "development", protection: "open", hasKey: true, sealedKey: sealed("a"), keyVersion: 3, ...ctx },
    ],
    claim: null,
  };
}

function linkedFor(vault: VaultInfo, opts: { isGuest?: boolean } = {}) {
  const request = vi.fn(async (_method: string, _path: string) => vault);
  const linked = {
    who: { isGuest: opts.isGuest ?? false, token: { kind: opts.isGuest ? "guest" : "folder" }, project: { id: PROJECT_ID } },
    apiUrl: API_URL,
    token: "t",
    client: { request },
    meta: null,
  } as unknown as Linked;
  return { linked, request };
}

const savedEnv = { CI: process.env.CI, GETMYENV_KEYCHAIN: process.env.GETMYENV_KEYCHAIN };

beforeEach(() => {
  delete process.env.CI;
  delete process.env.GETMYENV_KEYCHAIN;
  setKeyringForTests(memoryKeyring());
  resolveVaultPassword.mockClear();
});

afterEach(() => {
  setKeyringForTests(undefined);
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe("writeKey and the keychain cache", () => {
  it("uses the cached key of an open context, with the version from the vault, without the Vault password", async () => {
    const id = 101;
    await storeCachedContextKeys(ACCOUNT, [{ contextId: id, sealedRaw: JSON.stringify(sealed("a")), key: KEY }]);
    const { linked, request } = linkedFor(vaultWith({ id, keyVersion: 5 }));

    const out = await writeKey(linked, { id, slug: "development", protection: "open" });

    expect(Array.from(out.key)).toEqual(Array.from(KEY));
    expect(out.keyVersion).toBe(5);
    expect(resolveVaultPassword).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledWith("GET", "/api/cli/vault");
  });

  it("asks for the Vault password when the sealed key changed (rotation)", async () => {
    const id = 102;
    await storeCachedContextKeys(ACCOUNT, [{ contextId: id, sealedRaw: JSON.stringify(sealed("old")), key: KEY }]);
    const { linked } = linkedFor(vaultWith({ id, sealedKey: sealed("new") }));

    await expect(writeKey(linked, { id, slug: "development", protection: "open" })).rejects.toThrow("PASSWORD_PROMPT");
    expect(resolveVaultPassword).toHaveBeenCalled();
  });

  it("never reads the cache for a Read-only context", async () => {
    const id = 103;
    await storeCachedContextKeys(ACCOUNT, [{ contextId: id, sealedRaw: JSON.stringify(sealed("a")), key: KEY }]);
    const { linked } = linkedFor(vaultWith({ id, slug: "production", protection: "locked" }));

    await expect(writeKey(linked, { id, slug: "production", protection: "locked" })).rejects.toThrow("PASSWORD_PROMPT");
    expect(resolveVaultPassword).toHaveBeenCalled();
  });

  it("never reads the cache for a guest project", async () => {
    const id = 104;
    await storeCachedContextKeys(ACCOUNT, [{ contextId: id, sealedRaw: JSON.stringify(sealed("a")), key: KEY }]);
    const { linked } = linkedFor(vaultWith({ id }, "guest"), { isGuest: true });

    await expect(writeKey(linked, { id, slug: "development", protection: "open" })).rejects.toThrow("PASSWORD_PROMPT");
    expect(resolveVaultPassword).toHaveBeenCalledWith(expect.objectContaining({ isGuest: true }));
  });

  it("never reads the cache with GETMYENV_KEYCHAIN=0", async () => {
    const id = 105;
    await storeCachedContextKeys(ACCOUNT, [{ contextId: id, sealedRaw: JSON.stringify(sealed("a")), key: KEY }]);
    process.env.GETMYENV_KEYCHAIN = "0";
    const { linked } = linkedFor(vaultWith({ id }));

    await expect(writeKey(linked, { id, slug: "development", protection: "open" })).rejects.toThrow("PASSWORD_PROMPT");
    expect(resolveVaultPassword).toHaveBeenCalled();
  });
});

describe("request_values page unlocks", () => {
  it("a wrong Vault password without a terminal fails once with VaultUnlockFailed, no retry", async () => {
    const tty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
    resolveVaultPassword.mockResolvedValueOnce("wrong password");
    try {
      const { linked } = linkedFor(vaultWith({ id: 201 }));
      process.env.GETMYENV_KEYCHAIN = "0";
      await expect(contextKey(linked, { id: 201, slug: "development", protection: "open" })).rejects.toBeInstanceOf(VaultUnlockFailed);
      expect(resolveVaultPassword).toHaveBeenCalledTimes(1);
    } finally {
      if (tty) Object.defineProperty(process.stdin, "isTTY", tty);
      else delete (process.stdin as { isTTY?: boolean }).isTTY;
    }
  });

  it("forgetUnlockedKeys wipes the keys this process opened, so the next write fetches again", async () => {
    const id = 202;
    await storeCachedContextKeys(ACCOUNT, [{ contextId: id, sealedRaw: JSON.stringify(sealed("a")), key: KEY }]);
    const { linked, request } = linkedFor(vaultWith({ id }));
    const target = { id, slug: "development", protection: "open" as const };

    const first = await writeKey(linked, target);
    await writeKey(linked, target);
    expect(request).toHaveBeenCalledTimes(1);

    forgetUnlockedKeys();
    expect(Array.from(first.key).every((b) => b === 0)).toBe(true);

    await writeKey(linked, target);
    expect(request).toHaveBeenCalledTimes(2);
  });
});

// Each case derives a real key from a Vault password, which is slow on a busy machine.
describe("the keychain while an agent grant is active", { timeout: 60_000 }, () => {
  const PASSWORD = "grant-test-password";

  async function realVault(id: number): Promise<VaultInfo> {
    const user = await createUserKeys(PASSWORD);
    return {
      holder: "user",
      publicKey: user.publicKey,
      wrappedPrivateKey: user.wrapped,
      contexts: [
        {
          id,
          slug: "development",
          protection: "open",
          hasKey: true,
          sealedKey: sealContextKey(generateContextKey(), user.publicKey, id),
          keyVersion: 1,
        },
      ],
      claim: null,
    };
  }

  /** Unlock at a terminal in a fresh folder. True when the key landed in the keychain. */
  async function unlockIn(id: number, grantFile?: string): Promise<boolean> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "getmyenv-vault-grant-"));
    fs.mkdirSync(path.join(dir, ".git"));
    if (grantFile !== undefined) {
      fs.mkdirSync(path.join(dir, ".getmyenv"));
      fs.writeFileSync(path.join(dir, ".getmyenv", "grant.json"), grantFile);
    }
    const vault = await realVault(id);
    const { linked } = linkedFor(vault);
    const sealedKey = vault.contexts[0]!.sealedKey;
    const tty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    const prev = process.cwd();
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    resolveVaultPassword.mockResolvedValueOnce(PASSWORD);
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    process.chdir(dir);
    try {
      forgetUnlockedKeys();
      await contextKey(linked, { id, slug: "development", protection: "open", sealedKey });
      return (await readCachedContextKey(ACCOUNT, id, JSON.stringify(sealedKey))) !== null;
    } finally {
      process.chdir(prev);
      forgetUnlockedKeys();
      err.mockRestore();
      if (tty) Object.defineProperty(process.stdin, "isTTY", tty);
      else delete (process.stdin as { isTTY?: boolean }).isTTY;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  const grantJson = (expiresAt: string) =>
    JSON.stringify({
      version: 1,
      grants: {
        AbCdEfGhIjKlMnOpQrStUv: {
          key: Buffer.alloc(32, 1).toString("base64url"),
          apiOrigin: API_URL,
          projectId: PROJECT_ID,
          context: "development",
          names: ["API_KEY"],
          expiresAt,
          createdAt: new Date().toISOString(),
        },
      },
    });

  it("keeps a terminal unlock in the keychain without a grant", async () => {
    expect(await unlockIn(301)).toBe(true);
  });

  it("does not keep it while a grant is active in the folder", async () => {
    expect(await unlockIn(302, grantJson(new Date(Date.now() + 60_000).toISOString()))).toBe(false);
  });

  it("keeps it again once the grant has expired", async () => {
    expect(await unlockIn(303, grantJson(new Date(Date.now() - 60_000).toISOString()))).toBe(true);
  });

  it("does not keep it when grant.json is broken", async () => {
    expect(await unlockIn(304, "{ broken")).toBe(false);
  });
});


// Real keys from a Vault password: slow on a busy machine.
describe("the server cannot choose the key new context keys are sealed to", { timeout: 60_000 }, () => {
  const PASSWORD = "mismatch-test-password";

  async function withTty<T>(fn: () => Promise<T>): Promise<T> {
    const tty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
    process.env.GETMYENV_KEYCHAIN = "0";
    try {
      return await fn();
    } finally {
      forgetUnlockedKeys();
      if (tty) Object.defineProperty(process.stdin, "isTTY", tty);
      else delete (process.stdin as { isTTY?: boolean }).isTTY;
    }
  }

  it("refuses to unlock when the server's public key is not ours, and stores nothing", async () => {
    const user = await createUserKeys(PASSWORD);
    const attacker = generateKeypair();
    const vault: VaultInfo = {
      holder: "user",
      publicKey: attacker.publicKey,
      wrappedPrivateKey: user.wrapped,
      contexts: [{ id: 401, slug: "development", protection: "open", hasKey: false, sealedKey: null, keyVersion: 0 }],
      claim: null,
    };
    const { linked, request } = linkedFor(vault);
    resolveVaultPassword.mockResolvedValueOnce(PASSWORD);
    await withTty(async () => {
      await expect(
        contextKey(linked, { id: 401, slug: "development", protection: "open" }, { create: true })
      ).rejects.toBeInstanceOf(VaultKeyMismatch);
    });
    expect(request.mock.calls.filter(([method]) => method === "POST")).toHaveLength(0);
  });

  it("sends the opened key proof with a first context key, sealed to our own public key", async () => {
    const user = await createUserKeys(PASSWORD);
    const answer = new Uint8Array(32).fill(9);
    let share: { contextId: number; sealedKey: NonNullable<VaultContext["sealedKey"]> } | null = null;
    const current = (): VaultInfo => ({
      holder: "user",
      publicKey: user.publicKey,
      wrappedPrivateKey: user.wrapped,
      keyProof: { challenge: sealKeyProof(answer, user.publicKey), ticket: "t.k" },
      contexts: [
        {
          id: 402,
          slug: "development",
          protection: "open",
          hasKey: share !== null,
          sealedKey: share?.sealedKey ?? null,
          keyVersion: 1,
        },
      ],
      claim: null,
    });
    const posts: Array<Record<string, unknown>> = [];
    const request = vi.fn(async (method: string, _path: string, body?: unknown) => {
      if (method === "POST") {
        const b = body as { shares: Array<{ contextId: number; sealedKey: NonNullable<VaultContext["sealedKey"]> }> };
        posts.push(body as Record<string, unknown>);
        share = b.shares[0]!;
        return { ok: true };
      }
      return current();
    });
    const linked = {
      who: { isGuest: false, token: { kind: "folder" }, project: { id: PROJECT_ID } },
      apiUrl: API_URL,
      token: "t",
      client: { request },
      meta: null,
    } as unknown as Linked;
    resolveVaultPassword.mockResolvedValueOnce(PASSWORD);

    const key = await withTty(async () =>
      Array.from(await contextKey(linked, { id: 402, slug: "development", protection: "open" }, { create: true }))
    );

    expect(posts).toHaveLength(1);
    const post = posts[0] as { publicKey: string; proof: { ticket: string; answer: string } };
    expect(post.publicKey).toBe(user.publicKey);
    expect(post.proof.ticket).toBe("t.k");
    expect(Array.from(base64ToBytes(post.proof.answer))).toEqual(Array.from(answer));
    const priv = await unwrapPrivateKey(PASSWORD, user.wrapped);
    expect(Array.from(openSealedKey(share!.sealedKey, priv, 402))).toEqual(key);
  });
});
