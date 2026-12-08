import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CLOUDFLARE_TOP_LEVEL } from "@getmyenv/shared";
import {
  findWranglerConfig,
  pickWranglerEnv,
  readWranglerConfig,
  stripJsonc,
  workerTarget,
  wranglerEnvNames,
} from "./wrangler-config.js";

function tmp(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gme-wrangler-"));
  // A project root: the config search stops at the git root, never above it.
  fs.mkdirSync(path.join(dir, ".git"));
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  return dir;
}

const TOML = `
name = "api"
account_id = "0123456789abcdef0123456789abcdef"
main = "src/index.ts"

[vars]
LOG_LEVEL = "info"

[[kv_namespaces]]
binding = "CACHE"
id = "abc"

[env.staging]
routes = [
  { pattern = "staging.example.com/*", zone_name = "example.com" },
]
[env.staging.vars]
LOG_LEVEL = "debug"
FEATURE_X = "on"

[env.production]
name = "api-prod"
`;

describe("wrangler config", () => {
  it("reads JSONC with comments, trailing commas and slashes inside strings", () => {
    const text = `{
      // a comment
      "name": "api", /* block */
      "main": "src/index.ts",
      "routes": ["example.com/*",],
      "vars": { "URL": "https://example.com/a//b", },
    }`;
    expect(JSON.parse(stripJsonc(text))).toEqual({
      name: "api",
      main: "src/index.ts",
      routes: ["example.com/*"],
      vars: { URL: "https://example.com/a//b" },
    });
    expect(JSON.parse(stripJsonc('{"a": "x\\" // not a comment", }'))).toEqual({ a: 'x" // not a comment' });
  });

  it("maps environments to Worker names as Wrangler does", () => {
    const dir = tmp({ "wrangler.toml": TOML });
    const config = readWranglerConfig({ cwd: dir });
    expect(wranglerEnvNames(config)).toEqual(["production", "staging"]);
    expect(workerTarget(config, CLOUDFLARE_TOP_LEVEL)).toEqual({
      env: CLOUDFLARE_TOP_LEVEL,
      script: "api",
      accountId: "0123456789abcdef0123456789abcdef",
      varNames: ["LOG_LEVEL"],
      secretsRequired: null,
    });
    // No name of its own: <name>-<env>. vars are not inherited.
    expect(workerTarget(config, "staging")).toMatchObject({ script: "api-staging", varNames: ["LOG_LEVEL", "FEATURE_X"] });
    expect(workerTarget(config, "production")).toMatchObject({ script: "api-prod", varNames: [] });
    expect(() => workerTarget(config, "preview")).toThrow(/no \[env.preview\]. It has: production, staging/);
  });

  it("reads secrets.required per environment, without inheritance", () => {
    const dir = tmp({
      "wrangler.jsonc": JSON.stringify({
        name: "api",
        secrets: { required: ["API_KEY", "DB_URL"] },
        env: { staging: {}, production: { secrets: { required: ["API_KEY"] } } },
      }),
    });
    const config = readWranglerConfig({ cwd: dir });
    expect(workerTarget(config, CLOUDFLARE_TOP_LEVEL).secretsRequired).toEqual(["API_KEY", "DB_URL"]);
    expect(workerTarget(config, "staging").secretsRequired).toBeNull();
    expect(workerTarget(config, "production").secretsRequired).toEqual(["API_KEY"]);
  });

  it("refuses an account_id that is not one", () => {
    const dir = tmp({ "wrangler.jsonc": '{ "name": "api", "account_id": "../../x" }' });
    expect(() => workerTarget(readWranglerConfig({ cwd: dir }), CLOUDFLARE_TOP_LEVEL)).toThrow(/32 hex/);
  });

  it("searches each file name up the tree before the next, and follows the deploy redirect", () => {
    const dir = tmp({
      "wrangler.toml": 'name = "toml"',
      "wrangler.json": '{ "name": "json" }',
      "src/deep/.keep": "",
    });
    expect(path.basename(findWranglerConfig({ cwd: path.join(dir, "src", "deep") })!)).toBe("wrangler.json");
    // A parent wrangler.json beats a wrangler.toml in the folder itself, as in Wrangler.
    const nested = tmp({ "wrangler.json": '{ "name": "root" }', "app/wrangler.toml": 'name = "app"' });
    expect(readWranglerConfig({ cwd: path.join(nested, "app") }).raw.name).toBe("root");

    const vite = tmp({
      "wrangler.jsonc": '{ "name": "source" }',
      "dist/api/wrangler.json": '{ "name": "built" }',
      ".wrangler/deploy/config.json": JSON.stringify({ configPath: "../../dist/api/wrangler.json" }),
    });
    expect(readWranglerConfig({ cwd: vite }).raw.name).toBe("built");
  });

  it("explains a missing or broken config without quoting it", () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "gme-wrangler-none-"));
    // The temp dir may sit under a folder with a Wrangler config; only check the explicit path case strictly.
    expect(() => readWranglerConfig({ cwd: empty, config: "nope.toml" })).toThrow(/No Wrangler config at nope.toml/);
    const broken = tmp({ "wrangler.toml": 'name = "api"\n[vars]\nTOKEN = "sk_live_should_not_show\n' });
    let message = "";
    try {
      readWranglerConfig({ cwd: broken });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/Could not read wrangler.toml/);
    expect(message).not.toContain("sk_live");
  });

  it("picks the environment from --env, then the context name, and refuses a guess", () => {
    const config = readWranglerConfig({ cwd: tmp({ "wrangler.toml": TOML }) });
    expect(pickWranglerEnv(config, "production", "staging")).toEqual({ env: "staging", why: "flag" });
    expect(pickWranglerEnv(config, "production", "")).toEqual({ env: CLOUDFLARE_TOP_LEVEL, why: "flag" });
    expect(pickWranglerEnv(config, "staging", undefined)).toEqual({ env: "staging", why: "context" });
    // development is not an environment here, and the config has some: never fall back to the top level.
    expect(() => pickWranglerEnv(config, "development", undefined)).toThrow(/--env <name>, or --env= for the top-level/);

    const single = readWranglerConfig({ cwd: tmp({ "wrangler.jsonc": '{ "name": "api" }' }) });
    expect(pickWranglerEnv(single, "production", undefined)).toEqual({ env: CLOUDFLARE_TOP_LEVEL, why: "only" });
  });
});
