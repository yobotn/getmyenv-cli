import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  generateMachineIdentity,
  signAccessRequest,
  type MachineKeypair,
} from "@getmyenv/crypto";
import { MACHINE_PROOF_HEADER, machineProofMessageV2, PROJECT_ID_RE, type MachineProof } from "@getmyenv/shared";
import { getConfigDir } from "./fs.js";
import { restrictToOwner } from "./private-file.js";
import { isDefaultApiUrl, normalizeApiBase } from "./api-url.js";
import { plainLine } from "./terminal-text.js";

/**
 * The identity file for a project on a server. getmyenv.com keeps the first
 * layout, `machines/<projectId>.json`, so trusted machines stay trusted.
 * Another server gets its own folder, by a hash of its origin: a server can
 * never learn or reuse the key this machine shows another one.
 */
export function identityFile(projectId: string, apiUrl: string): string {
  if (!PROJECT_ID_RE.test(projectId)) throw new Error(`Unexpected project id ${JSON.stringify(projectId)}.`);
  const machines = path.join(getConfigDir(), "machines");
  if (isDefaultApiUrl(apiUrl)) return path.join(machines, `${projectId}.json`);
  let origin: string;
  try {
    origin = new URL(normalizeApiBase(apiUrl)).origin;
  } catch {
    throw new Error(`Unexpected API URL ${apiUrl}.`);
  }
  const server = createHash("sha256").update(`getmyenv:server:${origin}`).digest("hex").slice(0, 32);
  return path.join(machines, server, `${projectId}.json`);
}

/**
 * Machine identity per project and server, stored in the OS user config
 * (never the repo). It identifies this machine for read-only contexts. It does
 * not decrypt values.
 */
export function loadOrCreateIdentity(projectId: string, apiUrl: string): MachineKeypair {
  const file = identityFile(projectId, apiUrl);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error(`${file} is not a regular file. Refusing to use it.`);
  if (stat) {
    try {
      const data = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<MachineKeypair>;
      if (typeof data.publicKey === "string" && typeof data.privateKey === "string") {
        return { publicKey: data.publicKey, privateKey: data.privateKey };
      }
    } catch {
      /* regenerate below */
    }
  }
  const identity = generateMachineIdentity();
  fs.writeFileSync(file, JSON.stringify(identity, null, 2), { mode: 0o600 });
  // A rewritten broken file keeps its old mode otherwise.
  restrictToOwner(file);
  return identity;
}

export function machineLabel(): string {
  const fromEnv = plainLine(process.env.GETMYENV_MACHINE_LABEL ?? "").trim();
  if (fromEnv) return fromEnv.slice(0, 120);
  const user = process.env.USERNAME ?? process.env.USER ?? "user";
  return plainLine(`${user}@${os.hostname()}`).slice(0, 120) || "machine";
}

/** SHA-256 hex of the bearer token. The server computes the same, so a proof is bound to this token. */
export function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * A fresh machine proof. Version 2 signs the token hash and the label too, so
 * the server refuses it with another token or under another name. Sign a new
 * one per request: the server takes each signature once.
 */
export function signMachineProof(
  projectId: string,
  contextSlug: string,
  apiUrl: string,
  bearerHash: string
): MachineProof {
  const identity = loadOrCreateIdentity(projectId, apiUrl);
  const timestamp = String(Date.now());
  const label = machineLabel();
  const message = machineProofMessageV2(projectId, contextSlug, identity.publicKey, timestamp, bearerHash, label);
  return {
    version: 2,
    publicKey: identity.publicKey,
    label,
    signature: signAccessRequest(identity.privateKey, message),
    timestamp,
  };
}

/** The machine proof as a header, for requests without a body (the approval poll). */
export function machineProofHeader(
  projectId: string,
  contextSlug: string,
  apiUrl: string,
  bearerHash: string
): [string, string] {
  const proof = signMachineProof(projectId, contextSlug, apiUrl, bearerHash);
  return [MACHINE_PROOF_HEADER, Buffer.from(JSON.stringify(proof), "utf8").toString("base64url")];
}
