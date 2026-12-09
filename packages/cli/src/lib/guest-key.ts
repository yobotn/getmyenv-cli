import { VAULT_PASSWORD_HELP, validateVaultPassword } from "@getmyenv/shared";
import { CLAIM_FILE_INVALID, claimFileInvalid, claimFilePath, promptHidden, readClaimFile } from "./fs.js";
import { assertLocalFileNotCommitted } from "./credentials.js";
import { assertKnownGuest } from "./known-guests.js";

/** Ask for a new Vault password twice. Same rule as the dashboard. */
export async function promptNewVaultPassword(): Promise<string> {
  if (process.stdin.isTTY) console.error(VAULT_PASSWORD_HELP);
  const password = await promptHidden("New Vault password (hidden): ");
  if (!password) throw new Error("Vault password required.");
  const check = validateVaultPassword(password);
  if (!check.ok) throw new Error(check.error ?? VAULT_PASSWORD_HELP);
  const confirm = await promptHidden("Confirm Vault password (hidden): ");
  if (password !== confirm) throw new Error("Passwords did not match.");
  return password;
}

export type ResolveVaultPasswordOpts = {
  /** From whoami / ensureTokenAndLink. */
  isGuest?: boolean;
  /** Prompt label when a password is needed (unlock path). */
  prompt?: string;
  /**
   * Creating a new Vault (first wrap / no local key yet).
   * Prompts New + Confirm. Ignored for guests (claim.json passphrase).
   */
  create?: boolean;
};

/** Set while a request_values page submits: the Vault password typed on that page, or "" for none. */
let pagePassword: string | undefined;

/** Asked for on a request_values page. The page shows the Vault password field and asks again. */
export class VaultPasswordNeeded extends Error {
  constructor() {
    super("Enter your Vault password. This machine is not unlocked.");
  }
}

/** Run `work` with the Vault password from a request_values page instead of a terminal prompt. */
export async function withPagePassword<T>(password: string, work: () => Promise<T>): Promise<T> {
  pagePassword = password;
  try {
    return await work();
  } finally {
    pagePassword = undefined;
  }
}

/**
 * Guest projects wrap the guest private key with the passphrase in claim.json.
 * Use that silently so guest, set and run need no Vault password prompt.
 * Claimed projects prompt for the Vault password in a terminal.
 */
export async function resolveVaultPassword(opts: ResolveVaultPasswordOpts): Promise<string> {
  if (opts.isGuest) {
    // A claim.json someone else made holds their key: never encrypt with it silently.
    assertLocalFileNotCommitted(claimFilePath(), "claim.json");
    const claim = readClaimFile();
    if (claim?.passphrase) {
      await assertKnownGuest(claim.claimCode, claim.projectName);
      return claim.passphrase;
    }
    if (claimFileInvalid()) throw new Error(CLAIM_FILE_INVALID);
    throw new Error(
      "Guest project is missing .getmyenv/claim.json. Run it from the folder that created the project, or run: npx getmyenv claim"
    );
  }

  if (pagePassword !== undefined) {
    if (opts.create) {
      throw new Error("This account has no Vault password yet. Set it once in a terminal with npx getmyenv set --missing, or in the dashboard.");
    }
    if (!pagePassword) throw new VaultPasswordNeeded();
    return pagePassword;
  }

  if (opts.create) return promptNewVaultPassword();

  const password = await promptHidden(opts.prompt ?? "Vault password (hidden): ");
  if (!password) {
    throw new Error("Vault password required.");
  }
  return password;
}
