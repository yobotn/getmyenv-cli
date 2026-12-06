import { PUSH_PROVIDERS, PUSH_PROVIDER_TITLES } from "./push.js";

/**
 * What the homepage lists. Push targets are the platforms `push` writes to.
 * "Works with" are tools that read ordinary environment variables from `run`.
 * Every entry links to a docs page or guide that shows how.
 */
export type Integration = {
  name: string;
  /** Key in the web app's provider icons. */
  icon: string;
  href: string;
};

export const PUSH_TARGETS: readonly Integration[] = PUSH_PROVIDERS.map((p) => ({
  name: PUSH_PROVIDER_TITLES[p],
  icon: PUSH_PROVIDER_TITLES[p],
  href: p === "cloudflare" ? "/docs/cloudflare-workers" : "/docs/deploy-platforms",
}));

export const WORKS_WITH: readonly Integration[] = [
  { name: "Next.js", icon: "Next.js", href: "/docs/languages#frameworks" },
  { name: "Vite", icon: "Vite", href: "/docs/languages#frameworks" },
  { name: "Node.js", icon: "Node.js", href: "/docs/languages#node" },
  { name: "Python", icon: "Python", href: "/docs/languages#python" },
  { name: "Docker Compose", icon: "Docker", href: "/guides/docker-compose-encrypted-environment-variables" },
  { name: "Laravel", icon: "Laravel", href: "/docs/languages#frameworks" },
  { name: "Rails and Kamal", icon: "Rails", href: "/docs/languages#frameworks" },
  { name: "Prisma", icon: "Prisma", href: "/docs/languages#frameworks" },
  { name: "Turborepo", icon: "Turborepo", href: "/docs/languages#frameworks" },
  { name: "PM2 and systemd", icon: "PM2", href: "/docs/languages#frameworks" },
  { name: "Bun", icon: "Bun", href: "/guides/node-env-file-bun-deno-environment-variables" },
  { name: "Deno", icon: "Deno", href: "/guides/node-env-file-bun-deno-environment-variables" },
  { name: "Django", icon: "Django", href: "/guides/django-fastapi-environment-variables-without-dotenv" },
  { name: "FastAPI", icon: "FastAPI", href: "/guides/django-fastapi-environment-variables-without-dotenv" },
  { name: "Drizzle", icon: "Drizzle", href: "/guides/prisma-drizzle-migrations-in-production" },
  { name: "Fly.io", icon: "Fly.io", href: "/guides/fly-io-secrets-from-a-context" },
  { name: "Coolify", icon: "Coolify", href: "/guides/coolify-env-file-encrypted-until-deploy" },
];

/** AI coding agents that set up and run a project through the CLI or the MCP server. */
export const AGENT_TOOLS: readonly Integration[] = [
  { name: "Claude Code", icon: "Claude Code", href: "/docs/mcp" },
  { name: "Cursor", icon: "Cursor", href: "/docs/mcp" },
];
