import { z } from "zod";
import { HANDOFF_NO_PROJECT_MAX_CIPHERTEXT_CHARS, NEW_MACHINE_POLICIES, PROTECTIONS } from "./constants.js";
import { isOwnEnvName, isUnsafeEnvName } from "./run-env.js";
import { AGENT_GRANT_MAX_NAMES, COLLECT_MAX_NAMES, COLLECT_NOTE_MAX, MAX_CIPHERTEXT_CHARS, MAX_VALUES_PER_REQUEST } from "./facts.js";
import {
  CONTEXT_NAME_HELP,
  CONTEXT_NAME_MAX,
  CONTEXT_NAME_RE,
  CONTEXT_SLUG_RE,
  KEY_TAG_HELP,
  KEY_TAG_MAX,
  KEY_TAG_RE,
  VARIABLE_NAME_HELP,
  VARIABLE_NAME_RE,
} from "./slug.js";

export const emailSchema = z.string().email().max(320);

/** A variable name is a valid environment variable name. */
export const variableNameSchema = z
  .string()
  .min(1)
  .max(256)
  .regex(VARIABLE_NAME_RE, VARIABLE_NAME_HELP);

export const otpCodeSchema = z.string().regex(/^\d{6}$/);

/**
 * C0 and C1 control characters and DEL. A name holding them could move the
 * cursor, clear the screen or rewrite earlier lines when a terminal prints it.
 */
export const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/;
/** The same, apart from line breaks and tabs, for text that may span lines. */
export const CONTROL_CHARS_EXCEPT_LINES_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;
export const NO_CONTROL_CHARS_HELP = "Remove control characters.";

/** One line of free text, no control characters. */
export function plainLineSchema(max: number) {
  return z.string().max(max).refine((s) => !CONTROL_CHARS_RE.test(s), NO_CONTROL_CHARS_HELP);
}

/** Free text that may span lines: line breaks and tabs, no other control characters. */
export function plainTextSchema(max: number) {
  return z.string().max(max).refine((s) => !CONTROL_CHARS_EXCEPT_LINES_RE.test(s), NO_CONTROL_CHARS_HELP);
}

export const PROJECT_NAME_MAX = 120;
export const TOKEN_LABEL_MAX = 80;
export const MACHINE_LABEL_MAX = 120;

export const projectNameSchema = plainLineSchema(PROJECT_NAME_MAX).pipe(z.string().min(1));
export const tokenLabelSchema = plainLineSchema(TOKEN_LABEL_MAX).pipe(z.string().min(1));

export const PROJECT_DESCRIPTION_MAX = 200;

/** Empty clears the description. */
export const projectDescriptionSchema = z
  .string()
  .trim()
  .max(PROJECT_DESCRIPTION_MAX)
  .refine((s) => !CONTROL_CHARS_EXCEPT_LINES_RE.test(s), NO_CONTROL_CHARS_HELP);

export const updateProjectSchema = z.object({
  name: projectNameSchema.optional(),
  description: projectDescriptionSchema.optional(),
});

/** New context order: every context id of the project, once. */
export const contextOrderSchema = z.object({
  ids: z.array(z.number().int().positive()).min(1).max(100),
});

export const newMachinePolicySchema = z.enum(NEW_MACHINE_POLICIES);

/** Numeric ID from the DB, accepted as number or numeric string. */
export const idSchema = z.coerce.number().int().positive();

export const protectionSchema = z.enum(PROTECTIONS);

export const contextNameSchema = z
  .string()
  .trim()
  .min(1, "Name is required")
  .max(CONTEXT_NAME_MAX)
  .regex(CONTEXT_NAME_RE, CONTEXT_NAME_HELP);

export const keyTagSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(1)
  .max(KEY_TAG_MAX)
  .regex(KEY_TAG_RE, KEY_TAG_HELP);

export const contextSlugSchema = z
  .string()
  .trim()
  .regex(
    CONTEXT_SLUG_RE,
    "Slug must be lowercase letters, numbers and hyphens (max 40), starting with a letter or number"
  );

export const createContextSchema = z.object({
  name: contextNameSchema,
  slug: contextSlugSchema.optional(),
  protection: protectionSchema.optional(),
});

export const updateContextSchema = z.object({
  name: contextNameSchema.optional(),
  slug: contextSlugSchema.optional(),
  protection: protectionSchema.optional(),
});

const ciphertextSchema = z.string().min(1).max(MAX_CIPHERTEXT_CHARS);

/** A handoff id: 16 random bytes, base64url. The link is /h/<id>#<key>. */
export const HANDOFF_ID_RE = /^[A-Za-z0-9_-]{22}$/;
export const handoffIdSchema = z.string().regex(HANDOFF_ID_RE, "Invalid handoff id");

/**
 * A handoff PIN verifier: 32 bytes, base64url. Derived from the link's key and
 * the PIN (deriveHandoffPinKeys in @getmyenv/crypto), so it reveals neither.
 */
export const handoffPinVerifierSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/, "Invalid PIN verifier");

/** POST /api/cli/handoffs. The ciphertext is sealed with a key the server never gets. */
export const handoffCreateSchema = z.object({
  name: variableNameSchema,
  ciphertext: ciphertextSchema,
  expiresAt: z.string().datetime({ offset: true }),
  /** Set when the link has a PIN. The server checks it before it releases the ciphertext. */
  pinVerifier: handoffPinVerifierSchema.optional(),
});

/** POST .../handoffs/<id>/open. The PIN verifier, when the link has a PIN. */
export const handoffOpenSchema = z.object({
  pinVerifier: handoffPinVerifierSchema.optional(),
});

/** A handoff made without a project: one smaller value, no token. */
export const handoffNoProjectCreateSchema = handoffCreateSchema.extend({
  ciphertext: z.string().min(1).max(HANDOFF_NO_PROJECT_MAX_CIPHERTEXT_CHARS),
});

/** A collect request id: 16 random bytes, base64url. The link is /c/<id>#<public key>. */
export const COLLECT_ID_RE = /^[A-Za-z0-9_-]{22}$/;

/** A collect --note: one line of plain text, shown as text on the page. */
export const collectNoteSchema = z
  .string()
  .trim()
  .min(1)
  .max(COLLECT_NOTE_MAX, `The note is at most ${COLLECT_NOTE_MAX} characters.`)
  .regex(/^[^\u0000-\u001f\u007f]*$/, "The note is one line of plain text.");

/** POST /api/cli/collect. Names only: the public key stays in the link, never on the server. */
export const collectCreateSchema = z.object({
  context: contextSlugSchema,
  names: z
    .array(variableNameSchema)
    .min(1)
    .max(COLLECT_MAX_NAMES)
    .refine((names) => new Set(names).size === names.length, "Names must not repeat")
    .refine((names) => !names.some(isOwnEnvName), "Names starting with GETMYENV_ are the CLI's own settings")
    .refine(
      (names) => !names.some(isUnsafeEnvName),
      "A collect link cannot ask for a name that changes how programs start, like PATH or NODE_OPTIONS"
    ),
  note: collectNoteSchema.optional(),
  expiresAt: z.string().datetime({ offset: true }),
});

/** A sealed key as JSON. Bounded: a real one is about 200 characters. */
const sealedKeyJsonSchema = z.string().min(1).max(2000);

/** POST /api/collect/{id}/submit, from the page. Ciphertext only. */
/** A collect link made without a project: no context, and the CLI proves it made the link with a pull secret. */
export const collectNoProjectCreateSchema = collectCreateSchema.omit({ context: true });
/** The secret the CLI got when it made a link without a project: 32 random bytes, base64url. */
export const collectPullSecretSchema = z.object({ pullSecret: z.string().regex(/^[A-Za-z0-9_-]{43}$/, "Invalid pull secret") });

export const collectSubmitSchema = z.object({
  sealedKey: sealedKeyJsonSchema,
  values: z
    .record(variableNameSchema, ciphertextSchema)
    .refine((v) => Object.keys(v).length >= 1 && Object.keys(v).length <= COLLECT_MAX_NAMES, `Send 1 to ${COLLECT_MAX_NAMES} values`),
});

/** An agent grant id: 16 random bytes, base64url. */
export const AGENT_GRANT_ID_RE = /^[A-Za-z0-9_-]{22}$/;

/** POST /api/cli/agent-grants. Ciphertext sealed with a grant key the server never gets. */
export const agentGrantCreateSchema = z.object({
  context: contextSlugSchema,
  values: z
    .record(variableNameSchema, ciphertextSchema)
    .refine(
      (v) => Object.keys(v).length >= 1 && Object.keys(v).length <= AGENT_GRANT_MAX_NAMES,
      `Grant 1 to ${AGENT_GRANT_MAX_NAMES} names`
    ),
  expiresAt: z.string().datetime({ offset: true }),
});

export const encryptedValueSchema = z.object({
  name: variableNameSchema,
  ciphertext: ciphertextSchema,
  /** ISO-8601 with Z/offset, or null to clear. Omit to leave unchanged. */
  expiresAt: z.string().datetime({ offset: true }).nullable().optional(),
});

/**
 * Version of the context key the client encrypted with. Every ciphertext
 * write carries it. The server refuses a stale one with code `key_changed`.
 */
export const keyVersionSchema = z.number().int().min(0);

export const setValuesSchema = z.object({
  values: z.array(encryptedValueSchema).min(1).max(MAX_VALUES_PER_REQUEST),
  keyVersion: keyVersionSchema,
});

export const declareKeysSchema = z.object({
  names: z.array(variableNameSchema).min(1).max(MAX_VALUES_PER_REQUEST),
  /** Omit to leave tags unchanged. null clears. */
  tag: keyTagSchema.nullable().optional(),
});

/** One optional tag per key, shared by every context. null clears it. */
export const setKeyTagSchema = z.object({
  names: z.array(variableNameSchema).min(1).max(MAX_VALUES_PER_REQUEST),
  tag: keyTagSchema.nullable(),
});

/**
 * Rename a key. Values are bound to the name, so the client re-encrypts every
 * value under the new name and sends one ciphertext per context that has one.
 */
export const renameKeySchema = z.object({
  from: variableNameSchema,
  to: variableNameSchema,
  values: z
    .array(
      z.object({
        contextId: idSchema,
        ciphertext: ciphertextSchema,
        keyVersion: keyVersionSchema,
      })
    )
    .max(100),
});

/** Key name -> tag, as carried in backups. */
export const keyTagsSchema = z.record(variableNameSchema, keyTagSchema).optional();

/**
 * Machine proof sent with every value read. Version 2 signs
 * machineProofMessageV2(projectId, contextSlug, publicKey, timestamp,
 * tokenHash, label), so a proof cannot be replayed with another token or
 * label. Without a version it is the older machineProofMessage, accepted
 * for one CLI release.
 */
export const machineProofSchema = z.object({
  version: z.literal(2).optional(),
  publicKey: z.string().min(32).max(200),
  label: plainLineSchema(MACHINE_LABEL_MAX).pipe(z.string().min(1)),
  signature: z.string().min(1).max(400),
  timestamp: z.string().regex(/^\d+$/),
});

export type MachineProof = z.infer<typeof machineProofSchema>;

export function machineProofMessage(
  projectId: number | string,
  contextSlug: string,
  publicKey: string,
  timestamp: string
): string {
  return ["getmyenv", projectId, contextSlug, publicKey, timestamp].join(":");
}

/** Header that carries a machine proof (base64url JSON) on requests without a body. */
export const MACHINE_PROOF_HEADER = "X-Getmyenv-Machine";

/**
 * What a version 2 machine proof signs. tokenHash is the SHA-256 hex of the
 * bearer token, which the CLI and the server both compute. A JSON array, so a
 * label with any character cannot shift the other fields.
 */
export function machineProofMessageV2(
  projectId: number | string,
  contextSlug: string,
  publicKey: string,
  timestamp: string,
  tokenHash: string,
  label: string
): string {
  return JSON.stringify(["getmyenv-machine-v2", String(projectId), contextSlug, publicKey, timestamp, tokenHash, label]);
}

/** CLI value read: context by slug, plus the machine proof. */
export const resolveValuesSchema = z.object({
  context: contextSlugSchema,
  machine: machineProofSchema,
  purpose: z.enum(["run", "export", "push"]).optional(),
});

export const loginEmailSchema = z.object({
  email: emailSchema,
});

export const verifyOtpSchema = z.object({
  email: emailSchema,
  code: otpCodeSchema,
  trustDevice: z.boolean().optional(),
});

const base64 = (min: number, max: number) =>
  z
    .string()
    .min(min)
    .max(max)
    .regex(/^[A-Za-z0-9+/]+={0,2}$/, "Must be base64");

/** X25519 public key, base64 of 32 bytes. */
export const publicKeySchema = z.string().regex(/^[A-Za-z0-9+/]{43}=$/, "Invalid public key");

export const kdfParamsSchema = z
  .object({
    memory: z.number().int().min(19_456).max(1_048_576),
    iterations: z.number().int().min(2).max(10),
    parallelism: z.number().int().min(1).max(4),
    hashLength: z.literal(32),
  })
  .strict();

export const wrappedPrivateKeySchema = z
  .object({
    version: z.literal(2),
    kdf: z.literal("argon2id"),
    kdfParams: kdfParamsSchema,
    salt: base64(16, 64),
    nonce: base64(16, 16),
    ciphertext: base64(64, 64),
  })
  .strict();

export const sealedKeySchema = z
  .object({
    version: z.literal(2),
    algorithm: z.literal("X25519-HKDF-SHA256-AES-256-GCM"),
    ephemeralPublicKey: publicKeySchema,
    nonce: base64(16, 16),
    ciphertext: base64(64, 64),
  })
  .strict();

export const encryptedSecretPayloadSchema = z
  .object({
    /** 2: bound to the name. 3: a vault value bound to its context and key version too. */
    version: z.union([z.literal(2), z.literal(3)]),
    algorithm: z.literal("AES-256-GCM"),
    nonce: base64(16, 16),
    ciphertext: base64(24, MAX_CIPHERTEXT_CHARS),
  })
  .strict();

/** A user's or guest's keypair as stored on the server. */
export const userKeysSchema = z
  .object({
    publicKey: publicKeySchema,
    wrappedPrivateKey: wrappedPrivateKeySchema,
  })
  .strict();

/** A new account vault: the keypair and the same private key wrapped with the recovery code. */
export const vaultSetupSchema = userKeysSchema
  .extend({ recoveryWrappedKey: wrappedPrivateKeySchema })
  .strict();

/**
 * First keys from the CLI: a guest sends the keypair, an account also sends
 * the recovery wrap. The server refuses an account without it.
 */
export const holderKeysSchema = userKeysSchema
  .extend({ recoveryWrappedKey: wrappedPrivateKeySchema.optional() })
  .strict();

export const vaultVersionSchema = z.number().int().min(0);

/** Change the Vault password. Same public key, new wrapped private key. */
export const vaultRewrapSchema = userKeysSchema.extend({ vaultVersion: vaultVersionSchema }).strict();

/** Recover with the recovery code, or reset: both wraps, sent with the version they replace. */
export const vaultRecoverSchema = vaultSetupSchema.extend({ vaultVersion: vaultVersionSchema }).strict();

/** Make or replace the recovery code. */
export const recoveryRotateSchema = z
  .object({
    publicKey: publicKeySchema,
    vaultVersion: vaultVersionSchema,
    recoveryWrappedKey: wrappedPrivateKeySchema,
  })
  .strict();

/** An Ed25519 signature (format 3) and the signing public key that made it. */
export const keySignatureSchema = z
  .object({
    signerPublicKey: publicKeySchema,
    signature: z.string().regex(/^[A-Za-z0-9+/]{86}==$/, "Invalid signature"),
  })
  .strict();

/** One sealed context key, by context id. Signed since format 3. */
export const contextKeyShareSchema = z
  .object({
    contextId: idSchema,
    sealedKey: sealedKeySchema,
    signature: keySignatureSchema.optional(),
  })
  .strict();

/** A holder signs the shares it already holds (format 3). sealedKeyHash: base64 SHA-256 of the canonical sealed key. */
export const shareSignaturesSchema = z
  .object({
    signatures: z
      .array(
        z
          .object({
            contextId: idSchema,
            sealedKeyHash: z.string().regex(/^[A-Za-z0-9+/]{43}=$/, "Invalid hash"),
            signature: keySignatureSchema,
          })
          .strict()
      )
      .min(1)
      .max(100),
  })
  .strict();

export const contextKeySharesSchema = z.object({
  shares: z.array(contextKeyShareSchema).min(1).max(100),
  /** The public key the shares are sealed to. Refused when it is no longer the account's. */
  publicKey: publicKeySchema,
});
