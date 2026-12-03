import path from "node:path";
import { CLOUDFLARE_ACCOUNT_ID_RE, CLOUDFLARE_TOP_LEVEL, isReservedPushName } from "@getmyenv/shared";
import { pushApiBase } from "../lib/api-url.js";
import { PlatformError, platformRequest } from "./http.js";
import type { ApplyResult, Destination, PlannedVar, PushAdapter, Skipped } from "./types.js";
import { pickWranglerEnv, readWranglerConfig, workerTarget, type WorkerTarget } from "./wrangler-config.js";

/**
 * Cloudflare Workers secrets, written with the user's own API token.
 *
 * Secrets go in one `PATCH .../secrets-bulk` (JSON Merge Patch, the request
 * `wrangler secret bulk` sends): names in the body are set, `null` removes a
 * name, and every name left out stays as it is. So secrets set by someone
 * else are never touched unless the context has the same name, and a push is
 * one new deployment, not one per secret. Cloudflare never returns values,
 * so nothing here claims the Worker matches getmyenv.
 */

export const CLOUDFLARE_API = "https://api.cloudflare.com/client/v4";
/** Per variable (Workers platform limits). */
const MAX_VALUE_BYTES = 5 * 1024;
/** Variables per Worker, secrets and vars together. */
const FREE_MAX_VARS = 64;
const PAID_MAX_VARS = 128;
/** `wrangler secret bulk` sends at most this many per request. */
export const BULK_MAX = 100;
/** Retries for 429 and 5xx. Past its limit Cloudflare blocks the token for minutes, so a long wait is not retried. */
const MAX_RETRIES = 3;
const MAX_WAIT_SECONDS = 30;

/** Cloudflare: the latest version is not deployed (gradual deployments). Secrets cannot change until it is. */
const LATEST_NOT_DEPLOYED = new Set([10214, 10215]);
/** Cloudflare: Worker not found. */
const SCRIPT_NOT_FOUND = 10007;

export const isCloudflareReserved = (name: string) => isReservedPushName("cloudflare", name);

type CfSecret = { name: string; type: string };
type CfAccount = { id: string; name: string };
type CfEnvelope<T> = { success?: boolean; result?: T };

export type CloudflareAdapterOpts = {
  token: string;
  /** --env: undefined to pick from the context name, "" for the top level. */
  env?: string;
  config?: string;
  contextSlug: string;
  cwd?: string;
  accountIdEnv?: string;
  /** The token is the user's `wrangler login`, not CLOUDFLARE_API_TOKEN. Only changes messages. */
  viaWrangler?: boolean;
  /** For tests. */
  sleep?: (ms: number) => Promise<void>;
};

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function createCloudflareAdapter(opts: CloudflareAdapterOpts): PushAdapter {
  const base = pushApiBase(CLOUDFLARE_API);
  const sleep = opts.sleep ?? realSleep;
  const who = () => (opts.viaWrangler ? "Your Wrangler login" : "This token");
  let accountId = "";
  let worker: WorkerTarget | null = null;
  let configFile = "";
  let why: "flag" | "context" | "only" = "flag";
  let secrets: CfSecret[] | null = null;

  async function request<T>(method: "GET" | "PATCH", p: string, body?: unknown, contentType?: string): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await platformRequest<CfEnvelope<T>>({
          title: "Cloudflare",
          base,
          token: opts.token,
          method,
          path: p,
          body,
          contentType,
          authHint: opts.viaWrangler
            ? "that your Wrangler login can edit Workers on this account (npx wrangler login)"
            : "has Workers Scripts: Edit on this account",
        });
        return res?.result as T;
      } catch (err) {
        if (!(err instanceof PlatformError)) throw err;
        const retryable = err.status === 429 || (err.status >= 500 && err.status <= 504);
        if (!retryable || attempt >= MAX_RETRIES) throw explain(err);
        const wait = err.retryAfter ?? 2 ** attempt;
        if (wait > MAX_WAIT_SECONDS) throw explain(err);
        await sleep(wait * 1000);
      }
    }
  }

  function explain(err: PlatformError): Error {
    if (err.code !== undefined && LATEST_NOT_DEPLOYED.has(err.code)) {
      const env = worker && worker.env !== CLOUDFLARE_TOP_LEVEL ? ` --env ${worker.env}` : "";
      return new PlatformError(
        `The latest version of ${worker?.script ?? "this Worker"} is not deployed (a gradual deployment). Cloudflare only changes secrets of the deployed version. Finish it with npx wrangler versions deploy${env}, then push again.`,
        err.status,
        { code: err.code }
      );
    }
    if (err.status === 429) {
      return new PlatformError(
        `Cloudflare is rate limiting ${who().toLowerCase()}${err.retryAfter ? ` for ${Math.ceil(err.retryAfter / 60)} min` : ""}. Nothing more was sent. Push again later.`,
        429
      );
    }
    return err;
  }

  const secretsPath = () =>
    `/accounts/${encodeURIComponent(accountId)}/workers/scripts/${encodeURIComponent(worker!.script)}/secrets`;

  async function resolveAccount(fromConfig: string | undefined): Promise<string> {
    const fromEnv = (opts.accountIdEnv ?? process.env.CLOUDFLARE_ACCOUNT_ID)?.trim() || undefined;
    if (fromEnv && !CLOUDFLARE_ACCOUNT_ID_RE.test(fromEnv)) {
      throw new Error("CLOUDFLARE_ACCOUNT_ID is not a Cloudflare account id (32 hex characters).");
    }
    if (fromEnv && fromConfig && fromEnv !== fromConfig) {
      throw new Error(
        `CLOUDFLARE_ACCOUNT_ID and account_id in ${path.basename(configFile)} name different accounts. Unset one, so push and Wrangler use the same account.`
      );
    }
    if (fromEnv ?? fromConfig) return (fromEnv ?? fromConfig)!;
    const accounts = (await request<CfAccount[]>("GET", "/accounts?per_page=50")) ?? [];
    if (accounts.length === 1 && CLOUDFLARE_ACCOUNT_ID_RE.test(accounts[0]!.id)) return accounts[0]!.id;
    if (accounts.length === 0) {
      throw new Error(
        `${who()} sees no Cloudflare account. Set account_id in ${path.basename(configFile)} or CLOUDFLARE_ACCOUNT_ID.`
      );
    }
    const list = accounts.map((a) => `${a.id} (${a.name})`).join(", ");
    throw new Error(
      `${who()} can reach more than one Cloudflare account: ${list}. Set account_id in ${path.basename(configFile)} or CLOUDFLARE_ACCOUNT_ID.`
    );
  }

  async function loadSecrets(): Promise<CfSecret[]> {
    if (!secrets) {
      try {
        secrets = (await request<CfSecret[]>("GET", secretsPath())) ?? [];
      } catch (err) {
        if (err instanceof PlatformError && (err.status === 404 || err.code === SCRIPT_NOT_FOUND)) {
          const env = worker!.env === CLOUDFLARE_TOP_LEVEL ? "" : ` --env ${worker!.env}`;
          throw new Error(
            `No Worker named ${worker!.script} in account ${accountId}. push sets secrets on a deployed Worker and never uploads code. Deploy it once with npx wrangler deploy${env}, then push.`
          );
        }
        throw err;
      }
    }
    return secrets;
  }

  /** Crypto key secrets (secret_key) are not text. push neither replaces nor removes them. */
  const keySecrets = () => new Set((secrets ?? []).filter((s) => s.type !== "secret_text").map((s) => s.name));

  return {
    id: "cloudflare",
    title: "Cloudflare",
    get target() {
      return worker?.env ?? CLOUDFLARE_TOP_LEVEL;
    },
    isReserved: isCloudflareReserved,
    // A Worker secret is never shown again. Public prefixes mean nothing in a Worker's env.
    typeFor: () => "sensitive",
    check(values) {
      const skip: Skipped[] = [];
      const vars = new Set(worker?.varNames ?? []);
      const file = path.basename(configFile);
      for (const [name, value] of Object.entries(values)) {
        if (vars.has(name)) {
          skip.push({ name, reason: `${file} sets it under vars, and a secret cannot share a name with a var` });
        } else if (Buffer.byteLength(value) > MAX_VALUE_BYTES) {
          skip.push({ name, reason: "larger than 5 KB, the Cloudflare limit per variable" });
        }
      }
      return { skip, warnings: [] };
    },
    planNotes(plan) {
      const notes: string[] = [];
      if (!worker) return notes;
      const source =
        why === "context"
          ? `env ${worker.env} from ${path.basename(configFile)}, named like the context`
          : why === "only"
            ? `${path.basename(configFile)}, which has no environments`
            : worker.env === CLOUDFLARE_TOP_LEVEL
              ? `the top level of ${path.basename(configFile)}`
              : `env ${worker.env} from ${path.basename(configFile)}`;
      notes.push(`Worker ${worker.script} in account ${accountId}, from ${source}.`);
      notes.push(
        `Cloudflare deploys a new version of the Worker, with the code it runs now, when its secrets change. This push is ${Math.max(1, Math.ceil(plan.length / BULK_MAX))} ${plan.length > BULK_MAX ? "requests" : "request"}.`
      );
      const names = new Set([...(secrets ?? []).map((s) => s.name), ...plan.map((p) => p.name)]);
      const total = names.size + worker.varNames.length;
      if (total > FREE_MAX_VARS) {
        notes.push(
          `The Worker would have ${total} variables. Cloudflare allows ${FREE_MAX_VARS} on the Free plan and ${PAID_MAX_VARS} on Paid.`
        );
      }
      if (worker.secretsRequired) {
        const missing = worker.secretsRequired.filter((n) => !names.has(n));
        if (missing.length > 0) {
          notes.push(
            `secrets.required in ${path.basename(configFile)} lists names with no value in the context or the Worker: ${missing.join(", ")}. wrangler deploy will refuse until they are set.`
          );
        }
      }
      return notes;
    },
    async destination(): Promise<Destination> {
      const config = readWranglerConfig({ config: opts.config, cwd: opts.cwd });
      configFile = config.file;
      const pick = pickWranglerEnv(config, opts.contextSlug, opts.env);
      why = pick.why;
      worker = workerTarget(config, pick.env);
      accountId = await resolveAccount(worker.accountId);
      // Proves the token reaches this Worker before anything is decrypted.
      await loadSecrets();
      return {
        provider: "cloudflare",
        title: "Cloudflare",
        externalId: `${accountId}_${worker.script}`.slice(0, 100),
        externalName: worker.script,
        ownerSlug: accountId,
        label: worker.script,
        target: worker.env,
      };
    },
    async remoteNames() {
      const all = await loadSecrets();
      const keys = keySecrets();
      return all.map((s) => s.name).filter((n) => !isCloudflareReserved(n) && !keys.has(n));
    },
    async apply(upserts, prune): Promise<ApplyResult> {
      await loadSecrets();
      const result: ApplyResult = { written: [], pruned: [], notPruned: [], notWritten: [], notes: [] };
      const keys = keySecrets();
      type Entry = { name: string; value: string | null };
      const entries: Entry[] = [];
      for (const v of upserts) {
        if (keys.has(v.name)) {
          result.notWritten.push({ name: v.name, reason: "a crypto key secret in Cloudflare, not text. Change or remove it there" });
        } else {
          entries.push({ name: v.name, value: v.value });
        }
      }
      for (const name of prune) {
        if (keys.has(name)) result.notPruned.push({ name, reason: "a crypto key secret in Cloudflare" });
        else entries.push({ name, value: null });
      }

      let failed: string | null = null;
      for (let i = 0; i < entries.length; i += BULK_MAX) {
        const chunk = entries.slice(i, i + BULK_MAX);
        if (failed) {
          for (const e of chunk) {
            const s = { name: e.name, reason: "not sent after the error above" };
            if (e.value === null) result.notPruned.push(s);
            else result.notWritten.push(s);
          }
          continue;
        }
        const body: Record<string, { name: string; text: string; type: "secret_text" } | null> = {};
        for (const e of chunk) body[e.name] = e.value === null ? null : { name: e.name, text: e.value, type: "secret_text" };
        try {
          await request("PATCH", `${secretsPath()}-bulk`, { secrets: body }, "application/merge-patch+json");
          for (const e of chunk) {
            if (e.value === null) result.pruned.push(e.name);
            else result.written.push({ name: e.name, type: "sensitive" });
          }
        } catch (err) {
          failed = (err as Error).message;
          for (const e of chunk) {
            const s = { name: e.name, reason: failed };
            if (e.value === null) result.notPruned.push(s);
            else result.notWritten.push(s);
          }
        }
      }
      if (entries.length > BULK_MAX && result.written.length > 0) {
        result.notes.push(`Sent in ${Math.ceil(entries.length / BULK_MAX)} requests, so Cloudflare deployed more than one version.`);
      }
      return result;
    },
  };
}
