import { pcErr as pc } from "../lib/colors.js";
import { FACTS, GUEST_GRACE_DAYS } from "@getmyenv/shared";
import {
  bytesToBase64,
  openKeyProof,
  openSealedKey,
  publicKeyFromPrivate,
  judgeShare,
  sealContextKey,
  signingPublicKey,
  signShare,
  unwrapPrivateKey,
  wipe,
} from "@getmyenv/crypto";
import {
  clearClaimFile,
  ensureGitignoreHasEnv,
  promptHidden,
  readClaimFile,
  claimFileInvalid,
  CLAIM_FILE_INVALID,
  readLine,
  readProjectMeta,
  writeClaimFile,
  writeProjectMeta,
  type ClaimFile,
} from "../lib/fs.js";
import { readFolderToken, writeFolderToken } from "../lib/credentials.js";
import { ApiClient, ApiError, resolveApiUrl, type WhoamiResponse } from "../lib/api.js";
import { authorizeFolder, openBrowser, pollWithRetry, sleep } from "../lib/authorize.js";
import { createAccountKeys, type NewAccountKeys } from "../lib/recovery-code.js";
import { assertServerSigns, type VaultInfo } from "../lib/vault.js";
import { assertKnownGuest } from "../lib/known-guests.js";

export type ClaimOpts = { apiUrl?: string };

type StartRes =
  | { status: "invalid" | "claimed" | "expired" }
  | {
      status: "claimable";
      sessionId: string;
      pollSecret: string;
      userCode: string;
      expiresAt: string;
      projectName?: string;
      createdAt?: string;
    };

type PollRes = {
  status: "pending" | "approved" | "consumed" | "expired";
  token?: string;
};

async function askNewAccountKeys(): Promise<NewAccountKeys> {
  try {
    return await createAccountKeys();
  } catch (err) {
    throw new Error(`${err instanceof Error ? err.message : "Vault password required."} Run claim again.`);
  }
}

/**
 * Hand the context keys to the owner. The guest key opens them with the
 * claim.json passphrase, they are sealed to the owner's public key, and the
 * guest keys are deleted. Values stay as they are.
 */
async function finishClaim(owned: ApiClient, claim: ClaimFile): Promise<void> {
  const vault = await owned.request<VaultInfo>("GET", "/api/cli/vault");
  if (!vault.claim) {
    clearClaimFile();
    console.error(`${pc.green("✓")} ${pc.bold(claim.projectName)} is already set up. claim.json was removed.\n`);
    return;
  }

  // Claiming a guest project someone else made would hand you keys they also hold.
  await assertKnownGuest(claim.claimCode, claim.projectName);
  let guestKey: Uint8Array;
  try {
    guestKey = await unwrapPrivateKey(claim.passphrase, vault.claim.wrappedPrivateKey);
  } catch {
    throw new Error(
      "The guest passphrase does not open this project. Delete .getmyenv/claim.json and run claim again with the passphrase shown at creation."
    );
  }

  let ownerPublicKey = vault.publicKey;
  let keys: NewAccountKeys["keys"] | undefined;
  // The owner's private key signs the new shares (format 3).
  let ownerKey: Uint8Array | null = null;
  try {
    assertServerSigns(vault);
    if (ownerPublicKey) {
      // The context keys are sealed to this key. Check it is really the owner's.
      ownerKey = await ownerPrivateKey(vault);
    } else {
      const created = await askNewAccountKeys();
      ownerKey = created.privateKey;
      ownerPublicKey = created.publicKey;
      keys = created.keys;
    }
    const guestPublicKey = publicKeyFromPrivate(guestKey);
    const guestSigner = signingPublicKey(guestKey);
    // Prove this CLI holds the guest key, so a token and claim code alone cannot finish a claim.
    const { keyProof } = await owned.request<{ keyProof: { challenge: Parameters<typeof openKeyProof>[0]; ticket: string } }>(
      "POST",
      "/api/cli/vault/claim/challenge",
      { claimCode: claim.claimCode }
    );
    const proof = answerClaimChallenge(keyProof, guestKey);
    const shares = vault.claim.shares.map((s) => {
      const keyVersion = s.keyVersion ?? 0;
      // A guest share is signed by the guest key itself, or unsigned when an older CLI made it.
      const v = judgeShare(
        { contextId: s.contextId, keyVersion, recipientPublicKey: guestPublicKey, sealedKey: s.sealedKey },
        s.signature,
        [guestSigner]
      );
      if (v.verdict === "invalid" || v.verdict === "untrusted") throw new Error(FACTS.shareSignatureInvalid);
      const key = openSealedKey(s.sealedKey, guestKey, s.contextId);
      try {
        const sealedKey = sealContextKey(key, ownerPublicKey!, s.contextId);
        const signature = signShare(ownerKey!, {
          contextId: s.contextId,
          keyVersion,
          recipientPublicKey: ownerPublicKey!,
          sealedKey,
        });
        return { contextId: s.contextId, sealedKey, signature };
      } finally {
        wipe(key);
      }
    });
    await owned.request("POST", "/api/cli/vault/claim", {
      claimCode: claim.claimCode,
      ...(keys ? { keys } : {}),
      shares,
      proof,
    });
  } finally {
    wipe(guestKey);
    if (ownerKey) wipe(ownerKey);
  }

  clearClaimFile();
  ensureGitignoreHasEnv();
  console.error(
    `\n${pc.green("✓")} Claimed ${pc.bold(claim.projectName)}. ${keys ? "Vault password and recovery code set." : "It opens with your Vault password."}`
  );
  console.error(
    pc.dim("claim.json was removed. Read-only contexts like Production are now available in the dashboard.\n")
  );
}

/** Open the server's challenge with the guest private key. */
export function answerClaimChallenge(
  keyProof: { challenge: Parameters<typeof openKeyProof>[0]; ticket: string },
  guestKey: Uint8Array
): { ticket: string; answer: string } {
  const answer = openKeyProof(keyProof.challenge, guestKey);
  try {
    return { ticket: keyProof.ticket, answer: bytesToBase64(answer) };
  } finally {
    wipe(answer);
  }
}

/** The claim page URL: only the session id, after #. The claim code never leaves this machine for a URL. */
export function claimPageUrl(apiUrl: string, sessionId: string): string {
  return `${apiUrl.replace(/\/$/, "")}/claim#session=${encodeURIComponent(sessionId)}`;
}

/**
 * The guest token of this folder, for the claimed project. The server starts
 * a claim only with it, so a claim code alone cannot.
 */
export function guestTokenFor(claim: Pick<ClaimFile, "projectId">): string | null {
  const saved = readFolderToken();
  return saved && saved.projectId === claim.projectId ? saved.token : null;
}

/**
 * The owner's Vault password opens their private key, and its public key must be
 * the one the server sent. Otherwise a changed server row would get the keys.
 */
export async function assertOwnerPublicKey(vault: VaultInfo): Promise<void> {
  wipe(await ownerPrivateKey(vault));
}

/** The owner's private key, checked against the public key the server sent. Caller wipes it. */
export async function ownerPrivateKey(vault: VaultInfo): Promise<Uint8Array> {
  if (!vault.wrappedPrivateKey) throw new Error("This account has no Vault password yet. Run claim again.");
  for (let attempt = 1; ; attempt++) {
    const password = await promptHidden("Your Vault password (hidden), to check your key: ");
    if (!password) throw new Error("Vault password required. Run claim again.");
    let privateKey: Uint8Array;
    try {
      privateKey = await unwrapPrivateKey(password, vault.wrappedPrivateKey);
    } catch {
      if (attempt < 3) {
        console.error(pc.red("Wrong Vault password. Try again.\n"));
        continue;
      }
      throw new Error("Could not unlock. Check your Vault password, then run claim again.");
    }
    if (publicKeyFromPrivate(privateKey) !== vault.publicKey) {
      wipe(privateKey);
      throw new Error(FACTS.vaultKeyMismatch);
    }
    return privateKey;
  }
}

/** A signed-in folder token for the claimed project: reuse this folder's, or sign in. */
async function ownerClient(apiUrl: string, claim: ClaimFile): Promise<ApiClient> {
  const existing = readFolderToken();
  if (existing?.projectId === claim.projectId) {
    const client = new ApiClient(apiUrl, existing.token);
    try {
      const who = await client.request<WhoamiResponse>("GET", "/api/cli/whoami");
      if (!who.isGuest && who.token.kind === "folder") return client;
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
    }
  }
  console.error(pc.dim("Sign in and pick this project to finish.\n"));
  const pickAgain = (picked: string) => `You picked ${picked}. Run claim again and pick ${claim.projectName}.`;
  const who = await authorizeFolder({
    apiUrl,
    expected: { id: claim.projectId, name: claim.projectName, mismatch: pickAgain },
  });
  if (who.project.id !== claim.projectId) {
    throw new Error(pickAgain(who.project.name));
  }
  const token = readFolderToken()?.token;
  if (!token) throw new Error("Sign-in did not save a token. Run claim again.");
  return new ApiClient(apiUrl, token);
}

/** Claimed in the browser, but the CLI never finished. Finish with claim.json. */
async function resumeClaim(apiUrl: string, claim: ClaimFile): Promise<void> {
  console.error(pc.dim("This project is already claimed. Handing its keys to your account.\n"));
  await finishClaim(await ownerClient(apiUrl, claim), claim);
}

/** No claim.json here: ask for the claim code and guest passphrase printed when the project was created. */
async function askClaimDetails(): Promise<ClaimFile> {
  const meta = readProjectMeta();
  if (!meta?.projectId) {
    throw new Error(
      "No .getmyenv/claim.json or project.json in this folder. Run claim in the folder that created the guest project."
    );
  }
  console.error(pc.dim("No .getmyenv/claim.json here. Enter the claim code and guest passphrase shown when the project was created.\n"));
  const claimCode = (await readLine("Claim code: ")).trim();
  const passphrase = (await promptHidden("Guest passphrase (hidden): ")).trim();
  if (!claimCode || !passphrase) throw new Error("Claim code and guest passphrase required.");
  const data = {
    claimCode,
    passphrase,
    projectId: meta.projectId,
    projectName: meta.projectName ?? "this project",
    guestExpiresAt: "",
  };
  ensureGitignoreHasEnv();
  writeClaimFile(data);
  return { version: 1, ...data };
}

/**
 * Claim a guest project: sign in and take ownership in the browser, then
 * hand the context keys to the owner's account.
 */
export async function claimCommand(opts: ClaimOpts = {}): Promise<void> {
  console.error(pc.bold("\ngetmyenv claim\n"));

  if (!process.stdin.isTTY) {
    throw new Error("Claim needs a terminal. Run: npx getmyenv claim");
  }
  if (claimFileInvalid()) throw new Error(CLAIM_FILE_INVALID);
  const claim = readClaimFile() ?? (await askClaimDetails());

  const apiUrl = resolveApiUrl(opts.apiUrl);
  const client = new ApiClient(apiUrl);
  const start = await new ApiClient(apiUrl, guestTokenFor(claim) ?? undefined).request<StartRes>(
    "POST",
    "/api/claim/start",
    { claimCode: claim.claimCode }
  );
  if (start.status === "invalid") {
    throw new Error("This claim code is not valid. Check .getmyenv/claim.json or the code shown at creation.");
  }
  if (start.status === "expired") {
    throw new Error(`This guest project expired more than ${GUEST_GRACE_DAYS} days ago. It can no longer be claimed.`);
  }
  if (start.status === "claimed") {
    await resumeClaim(apiUrl, claim);
    return;
  }
  if (start.status !== "claimable") throw new Error("Unexpected claim status. Run claim again.");
  const session = start;

  const claimUrl = claimPageUrl(apiUrl, session.sessionId);
  console.error("\nOpen this URL to claim the project:\n");
  console.error(`  ${claimUrl}\n`);
  const made = session.createdAt ? `, made ${new Date(session.createdAt).toLocaleString()}` : "";
  console.error(`The page must show ${pc.bold(session.projectName ?? claim.projectName)}${made}.`);
  console.error(`Enter this code on the page: ${pc.bold(session.userCode)}\n`);
  openBrowser(claimUrl);
  console.error(pc.dim("Opened in your browser. Waiting...\n"));

  const deadline = new Date(session.expiresAt).getTime();
  let newToken: string | null = null;
  while (Date.now() < deadline) {
    // A dropped connection or a server hiccup is retried until the deadline.
    const poll = await pollWithRetry(
      () =>
        client.request<PollRes>("POST", "/api/claim/poll", {
          claimCode: claim.claimCode,
          sessionId: session.sessionId,
          pollSecret: session.pollSecret,
        }),
      deadline
    );
    if (!poll) break;
    if (poll.status === "approved" && poll.token) {
      newToken = poll.token;
      break;
    }
    if (poll.status === "consumed") {
      throw new Error("This claim session was already used. Run claim again.");
    }
    if (poll.status === "expired") {
      throw new Error("Claim session expired. Run claim again.");
    }
    const remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
    process.stderr.write(`\r${pc.dim(`Waiting... ${String(remaining).padStart(2, "0")}s`)}   `);
    await sleep(2000);
  }
  process.stderr.write("\n");
  if (!newToken) throw new Error("Claim timed out. Run claim again.");

  writeFolderToken({ token: newToken, apiUrl, projectId: claim.projectId });
  const meta = readProjectMeta();
  writeProjectMeta({
    ...(meta ?? {}),
    projectId: claim.projectId,
    projectName: claim.projectName,
  });

  await finishClaim(new ApiClient(apiUrl, newToken), claim);
}
