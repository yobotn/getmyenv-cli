import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { detectWorkerDev, secretsDeclaration, workerDevHints } from "./wrangler-dev.js";

function dir(files: Record<string, string>): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "gme-wdev-"));
  for (const [rel, text] of Object.entries(files)) fs.writeFileSync(path.join(d, rel), text);
  return d;
}

const names = ["API_KEY", "DATABASE_URL"];

describe("wrangler dev under run", () => {
  it("recognises wrangler dev directly, through npx, and through package scripts", () => {
    const cwd = dir({
      "package.json": JSON.stringify({
        scripts: { dev: "wrangler dev --env staging", start: "node x.js", web: "vite dev" },
        devDependencies: { "@cloudflare/vite-plugin": "^1.0.0" },
      }),
    });
    expect(detectWorkerDev(["wrangler", "dev"], cwd, {})).toEqual({ env: undefined, envFile: false });
    expect(detectWorkerDev(["npx", "wrangler", "dev", "-e", "prod"], cwd, {})?.env).toBe("prod");
    expect(detectWorkerDev(["C:\\x\\node_modules\\.bin\\wrangler.cmd", "dev", "--env=qa"], cwd, {})?.env).toBe("qa");
    expect(detectWorkerDev(["pnpm", "dev"], cwd, {})?.env).toBe("staging");
    expect(detectWorkerDev(["npm", "run", "web"], cwd, { CLOUDFLARE_ENV: "staging" })?.env).toBe("staging");
    expect(detectWorkerDev(["npm", "start"], cwd, {})).toBeNull();
    expect(detectWorkerDev(["wrangler", "deploy"], cwd, {})).toBeNull();
    expect(detectWorkerDev(["node", "server.js"], cwd, {})).toBeNull();
  });

  it("says nothing without a Wrangler config or for other commands", () => {
    const cwd = dir({ "wrangler.jsonc": '{ "name": "api" }' });
    expect(workerDevHints({ args: ["node", "x.js"], cwd, env: {}, names })).toEqual([]);
  });

  it("warns that a .dev.vars file wins over run, and never prints values", () => {
    const cwd = dir({ "wrangler.jsonc": '{ "name": "api" }', ".dev.vars": "API_KEY=sk_live_dev_vars_value\n" });
    const lines = workerDevHints({ args: ["wrangler", "dev"], cwd, env: {}, names }).join("\n");
    expect(lines).toContain("Wrangler reads .dev.vars and then ignores the variables run passes");
    expect(lines).toContain("npx getmyenv import .dev.vars");
    expect(lines).not.toContain("sk_live");
  });

  it("picks .dev.vars.<env> for wrangler dev --env, and skips the warning with --env-file", () => {
    const cwd = dir({ "wrangler.jsonc": '{ "name": "api", "env": { "staging": {} } }', ".dev.vars.staging": "A=1" });
    expect(workerDevHints({ args: ["wrangler", "dev", "--env", "staging"], cwd, env: {}, names }).join("\n")).toContain(
      "npx getmyenv import .dev.vars.staging -c staging"
    );
    expect(
      workerDevHints({ args: ["wrangler", "dev", "--env", "staging", "--env-file", ".env.ci"], cwd, env: {}, names }).join("\n")
    ).not.toContain(".dev.vars");
  });

  it("shows the secrets block to add when Wrangler would not pass the variables", () => {
    const toml = dir({ "wrangler.toml": 'name = "api"' });
    const lines = workerDevHints({ args: ["wrangler", "dev"], cwd: toml, env: {}, names });
    expect(lines[0]).toContain("Wrangler does not pass these variables to the Worker yet");
    expect(lines[1]).toBe('  secrets = { required = ["API_KEY", "DATABASE_URL"] }');
    expect(secretsDeclaration("wrangler.jsonc", ["A"])).toBe('"secrets": { "required": ["A"] }');
  });

  it("is quiet when secrets.required covers the context, and names what it leaves out", () => {
    const cwd = dir({ "wrangler.jsonc": JSON.stringify({ name: "api", secrets: { required: ["API_KEY", "DATABASE_URL"] } }) });
    expect(workerDevHints({ args: ["wrangler", "dev"], cwd, env: {}, names })).toEqual([]);
    expect(
      workerDevHints({ args: ["wrangler", "dev"], cwd, env: {}, names: [...names, "EXTRA"] }).join("\n")
    ).toContain("Not in it, so not passed to the Worker: EXTRA.");
  });

  it("notes that CLOUDFLARE_INCLUDE_PROCESS_ENV passes the whole shell", () => {
    const cwd = dir({ "wrangler.jsonc": '{ "name": "api" }' });
    expect(
      workerDevHints({ args: ["wrangler", "dev"], cwd, env: { CLOUDFLARE_INCLUDE_PROCESS_ENV: "true" }, names }).join("\n")
    ).toContain("every variable of this shell");
  });
});
