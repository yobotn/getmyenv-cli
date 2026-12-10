import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  base64ToBytes,
  createUserKeys,
  encryptContextValue,
  encryptSecret,
  generateContextKey,
  serializePayload,
  generateKeypair,
  joinServerToken,
  openSealedKey,
  sealContextKey,
  sealKeyProof,
  signingPublicKey,
  signShare,
  unwrapPrivateKey,
  verifyShare,
} from "@getmyenv/crypto";
import { FACTS, writesContextValueV3 } from "@getmyenv/shared";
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

const { VaultKeyMismatch, VaultUnlockFailed, contextKey, forgetUnlockedKeys, openContextValue, sealValue, writeKey } =
  await import("./vault.js");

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
    protocol: 3,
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

const savedEnv = {
  CI: process.env.CI,
  GETMYENV_KEYCHAIN: process.env.GETMYENV_KEYCHAIN,
  GETMYENV_CONFIG_DIR: process.env.GETMYENV_CONFIG_DIR,
  GETMYENV_TOKEN: process.env.GETMYENV_TOKEN,
};

beforeEach(() => {
  process.env.GETMYENV_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "getmyenv-vault-config-"));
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
    let share: { contextId: number; sealedKey: NonNullable<VaultContext["sealedKey"]>; signature?: VaultContext["signature"] } | null = null;
    const current = (): VaultInfo => ({
      protocol: 3,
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
          signature: share?.signature ?? null,
          keyVersion: 1,
        },
      ],
      claim: null,
    });
    const posts: Array<Record<string, unknown>> = [];
    const request = vi.fn(async (method: string, _path: string, body?: unknown) => {
      if (method === "POST") {
        const b = body as { shares: Array<{ contextId: number; sealedKey: NonNullable<VaultContext["sealedKey"]>; signature?: VaultContext["signature"] }> };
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
    // Signed by our own signing key, for the context's key version.
    expect(share!.signature?.signerPublicKey).toBe(signingPublicKey(priv));
    expect(
      verifyShare({ contextId: 402, keyVersion: 1, recipientPublicKey: user.publicKey, sealedKey: share!.sealedKey }, share!.signature)
    ).toBe(true);
  });

  it("does not write a first context key to a server that does not check signatures", async () => {
    const user = await createUserKeys(PASSWORD);
    const vault: VaultInfo = {
      holder: "user",
      publicKey: user.publicKey,
      wrappedPrivateKey: user.wrapped,
      keyProof: { challenge: sealKeyProof(new Uint8Array(32).fill(1), user.publicKey), ticket: "t" },
      contexts: [{ id: 403, slug: "development", protection: "open", hasKey: false, sealedKey: null, keyVersion: 0 }],
      claim: null,
    };
    const { linked, request } = linkedFor(vault);
    resolveVaultPassword.mockResolvedValueOnce(PASSWORD);
    await withTty(async () => {
      await expect(contextKey(linked, { id: 403, slug: "development", protection: "open" }, { create: true })).rejects.toThrow(
        FACTS.serverTooOldForSigning
      );
    });
    expect(request.mock.calls.filter(([method]) => method === "POST")).toHaveLength(0);
  });
});

// Real keys from a Vault password: slow on a busy machine.
describe("who may sign a context key share", { timeout: 60_000 }, () => {
  const PASSWORD = "signer-test-password";
  const ID = 501;

  async function setup(opts: { member?: boolean; signer?: Uint8Array | null; keyVersion?: number }) {
    const user = await createUserKeys(PASSWORD);
    const priv = await unwrapPrivateKey(PASSWORD, user.wrapped);
    const sealedKey = sealContextKey(generateContextKey(), user.publicKey, ID);
    const keyVersion = opts.keyVersion ?? 2;
    const signer = opts.signer === undefined ? priv : opts.signer;
    const signature = signer
      ? signShare(signer, { contextId: ID, keyVersion, recipientPublicKey: user.publicKey, sealedKey })
      : null;
    const vault: VaultInfo = {
      protocol: 3,
      holder: "user",
      publicKey: user.publicKey,
      wrappedPrivateKey: user.wrapped,
      contexts: [{ id: ID, slug: "development", protection: "open", hasKey: true, sealedKey, signature, keyVersion }],
      claim: null,
    };
    const posts: Array<{ path: string; body: unknown }> = [];
    const request = vi.fn(async (method: string, p: string, body?: unknown) => {
      if (method === "POST") {
        posts.push({ path: p, body });
        return { ok: true };
      }
      return vault;
    });
    const linked = {
      who: { isGuest: false, token: { kind: "folder", member: opts.member ?? false }, project: { id: PROJECT_ID } },
      apiUrl: API_URL,
      token: "t",
      client: { request },
      meta: null,
    } as unknown as Linked;
    return { linked, posts, priv, vault };
  }

  async function open(linked: Linked) {
    const tty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
    process.env.GETMYENV_KEYCHAIN = "0";
    resolveVaultPassword.mockResolvedValueOnce(PASSWORD);
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      return await contextKey(linked, { id: ID, slug: "development", protection: "open" });
    } finally {
      forgetUnlockedKeys();
      err.mockRestore();
      if (tty) Object.defineProperty(process.stdin, "isTTY", tty);
      else delete (process.stdin as { isTTY?: boolean }).isTTY;
    }
  }

  it("opens its own share signed by its own key", async () => {
    const { linked } = await setup({});
    await expect(open(linked)).resolves.toBeInstanceOf(Uint8Array);
  });

  it("refuses its own share signed by another key, even a valid signature", async () => {
    const { linked } = await setup({ signer: generateKeypair().privateKey });
    await expect(open(linked)).rejects.toThrow(FACTS.shareSignerUnknown);
  });

  it("refuses a signature made for another key version", async () => {
    const { linked, vault } = await setup({});
    vault.contexts[0]!.keyVersion = 3;
    await expect(open(linked)).rejects.toThrow(FACTS.shareSignatureInvalid);
  });

  it("a member takes the owner's key on first use, then refuses a share signed by any other key", async () => {
    const owner = generateKeypair().privateKey;
    const first = await setup({ member: true, signer: owner });
    await expect(open(first.linked)).resolves.toBeInstanceOf(Uint8Array);
    const other = generateKeypair().privateKey;
    const { vault, linked } = first;
    const c = vault.contexts[0]!;
    const pub = vault.publicKey!;
    c.signature = signShare(other, { contextId: ID, keyVersion: c.keyVersion, recipientPublicKey: pub, sealedKey: c.sealedKey! });
    await expect(open(linked)).rejects.toThrow(FACTS.shareSignerUnknown);
    c.signature = signShare(owner, { contextId: ID, keyVersion: c.keyVersion, recipientPublicKey: pub, sealedKey: c.sealedKey! });
    await expect(open(linked)).resolves.toBeInstanceOf(Uint8Array);
  });

  it("signs an unsigned share once, then refuses an unsigned share for that context", async () => {
    const { linked, posts, vault, priv } = await setup({ signer: null });
    await expect(open(linked)).resolves.toBeInstanceOf(Uint8Array);
    const up = posts.find((p) => p.path === "/api/cli/vault/signatures");
    const sig = (up?.body as { signatures: Array<{ signature: { signerPublicKey: string } }> }).signatures[0]!;
    expect(sig.signature.signerPublicKey).toBe(signingPublicKey(priv));
    // The server now serves it unsigned again (or a planted one): refused.
    await expect(open(linked)).rejects.toThrow(FACTS.shareUnsigned);
    expect(vault.contexts[0]!.signature).toBeNull();
  });

  it("a server token made with the owner's signing key opens only a share that key signed", async () => {
    const owner = generateKeypair().privateKey;
    const token = generateKeypair();
    const sealedKey = sealContextKey(generateContextKey(), token.publicKey, ID);
    const ctx = { id: ID, slug: "production", protection: "locked" as const, hasKey: true, sealedKey, keyVersion: 4 };
    const vault: VaultInfo = { protocol: 3, holder: "token", publicKey: null, wrappedPrivateKey: null, contexts: [ctx], claim: null };
    const linked = {
      who: { isGuest: false, token: { kind: "server" }, project: { id: PROJECT_ID } },
      apiUrl: API_URL,
      token: "t",
      client: { request: vi.fn(async () => vault) },
      meta: null,
    } as unknown as Linked;
    process.env.GETMYENV_TOKEN = joinServerToken("authpart", token.privateKey, signingPublicKey(owner));
    const target = { id: ID, slug: "production", protection: "locked" as const };
    const fields = { contextId: ID, keyVersion: 4, recipientPublicKey: token.publicKey, sealedKey };
    (ctx as VaultContext).signature = signShare(generateKeypair().privateKey, fields);
    await expect(contextKey(linked, target)).rejects.toThrow(FACTS.shareSignerUnknown);
    (ctx as VaultContext).signature = null;
    await expect(contextKey(linked, target)).rejects.toThrow(FACTS.shareSignatureInvalid);
    (ctx as VaultContext).signature = signShare(owner, fields);
    await expect(contextKey(linked, target)).resolves.toBeInstanceOf(Uint8Array);
    forgetUnlockedKeys();
  });
});

describe("vault values bound to their context", () => {
  it("open version 2 and version 3 values; a version 3 value from another context or key version does not open", async () => {
    forgetUnlockedKeys();
    const { linked } = linkedFor(vaultWith({ id: 9, keyVersion: 3 }));
    const key = generateContextKey();
    const v3 = serializePayload(encryptContextValue(key, { contextId: 9, keyVersion: 3 }, "API_KEY", "s3"));
    const v2 = serializePayload(encryptSecret(key, "API_KEY", "s2"));
    expect(await openContextValue(linked, { id: 9 }, key, "API_KEY", v3)).toBe("s3");
    expect(await openContextValue(linked, { id: 9 }, key, "API_KEY", v2)).toBe("s2");
    const moved = serializePayload(encryptContextValue(key, { contextId: 8, keyVersion: 3 }, "API_KEY", "x"));
    await expect(openContextValue(linked, { id: 9 }, key, "API_KEY", moved)).rejects.toThrow();
    const old = serializePayload(encryptContextValue(key, { contextId: 9, keyVersion: 2 }, "API_KEY", "x"));
    await expect(openContextValue(linked, { id: 9 }, key, "API_KEY", old)).rejects.toThrow();
  });

  it("write version 2 while older CLIs are still accepted, version 3 once MIN_CLI_VERSION reaches the signing release", () => {
    const key = generateContextKey();
    const version = JSON.parse(sealValue(key, { contextId: 9, keyVersion: 3 }, "API_KEY", "s")).version;
    expect(version).toBe(writesContextValueV3() ? 3 : 2);
  });
});
