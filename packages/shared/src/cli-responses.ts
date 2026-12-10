import { z } from "zod";
import { NEW_MACHINE_POLICIES, PROTECTIONS } from "./constants.js";

/** A project id as the CLI API sends it: a positive integer, as text. */
export const PROJECT_ID_RE = /^[1-9]\d{0,17}$/;

/**
 * `GET /api/cli/whoami`, as the CLI checks it before use. The project id ends
 * up in file names on the user's machine, so it must be digits only. Extra
 * fields are kept, for newer servers.
 */
export const cliWhoamiSchema = z
  .object({
    project: z.object({ id: z.string().regex(PROJECT_ID_RE), name: z.string().max(500) }).passthrough(),
    vaultSet: z.boolean(),
    token: z
      .object({
        kind: z.enum(["folder", "guest", "server"]),
        label: z.string().nullable(),
        context: z.string().nullable(),
        allowedCidrs: z.array(z.string()),
        newMachinePolicy: z.enum(NEW_MACHINE_POLICIES).nullable(),
        member: z.boolean().optional(),
      })
      .passthrough(),
    user: z.object({ email: z.string() }).passthrough().nullable(),
    isGuest: z.boolean(),
    guestExpiresAt: z.string().nullable(),
    contexts: z.array(
      z
        .object({ id: z.number().int(), slug: z.string(), name: z.string(), protection: z.enum(PROTECTIONS) })
        .passthrough()
    ),
    keys: z.array(z.object({ name: z.string(), status: z.record(z.string(), z.string()) }).passthrough()),
    rotationNeeded: z.array(z.string()).optional(),
  })
  .passthrough();
