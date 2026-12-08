<div align="center">

<a href="https://getmyenv.com"><img src=".github/assets/readme-banner.gif" alt="getmyenv. Hand off keys, not .env files. npx getmyenv run -- npm run dev" width="900"></a>

Send, ask for and store API keys, encrypted on your device. No SDK, no code changes.<br>
Values are encrypted on your machine. The server stores ciphertext only.

[![npm](https://img.shields.io/npm/v/getmyenv?color=7ae78d&label=npm)](https://www.npmjs.com/package/getmyenv)
[![CI](https://github.com/yobotn/getmyenv-cli/actions/workflows/ci.yml/badge.svg)](https://github.com/yobotn/getmyenv-cli/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-7ae78d)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D24-7ae78d)](https://nodejs.org)

[Website](https://getmyenv.com) · [Docs](https://getmyenv.com/docs) · [Security model](https://getmyenv.com/docs/security) · [Crypto spec](packages/crypto/SPEC.md) · [Changelog](https://getmyenv.com/changelog)

</div>

```bash
cd your-project
npx getmyenv                       # set up this folder, no account needed
npx getmyenv import                # encrypt your .env and upload it
npx getmyenv run -- npm run dev    # start your app with the values
```

<p align="center">
  <img src=".github/assets/readme-demo.gif" alt="An animated terminal. getmyenv starts a guest project, import encrypts .env and .env.staging, run starts the app with three variables, and context create adds a Customer Acme context." width="880">
</p>

That is the whole setup. Your app still reads `process.env`, `os.environ` or `ENV`. It just stops depending on a `.env` file sitting on disk.

<p align="center">
  <img src="https://getmyenv.com/screens/variables.png" alt="The Production context of a project lists API_URL, DATABASE_URL, LOG_LEVEL and PORT as Set and STRIPE_KEY as Missing." width="900">
</p>

## Why

`.env` files work until they don't. One copy lives on your laptop, another in a chat thread, an older one on the server, and nobody is sure which is current. A new teammate asks for "the env". An AI agent in your editor can read the file whenever it likes.

<p align="center">
  <img src=".github/assets/readme-hub.png" alt="Copies of the same variables in .env on a laptop, .env.local on a teammate's machine, a key pasted in chat, CI secrets, .env.production on a server and env.txt in an email all join one encrypted project, my-api, with Development, Staging and Production contexts." width="520">
</p>

getmyenv keeps the part that works, environment variables, and removes the file:

- **One place for every value.** Each project has contexts: Development, Staging, Production, Customer Acme. Values are set once, per context.
- **Encrypted before upload.** The CLI or your browser encrypts each value. We store ciphertext and never see your Vault password.
- **Injected at start.** `npx getmyenv run -- <command>` decrypts the values for one context and starts your process with them. No .env file is written.
- **Any language.** The CLI needs Node 24 or newer where the app starts, also in a Python, Ruby or PHP container. Your app needs nothing.

## What you get

| | |
| --- | --- |
| **Contexts** | New projects start with Development (open) and Production (Read-only). Add as many as you need: `npx getmyenv context create "Customer Acme"`. |
| **Read-only contexts** | Production values that the CLI can read but never change. Only the owner sets Read-only values, in the dashboard. |
| **Servers** | A server token reads one Read-only context. New machines can wait for your approval, or become trusted machines. |
| **Teams** | Invite people per context. Each member gets their own sealed copy of each context key they can read. |
| **Explain before run** | `npx getmyenv run --explain` lists every name and where it comes from. Never values. |
| **Missing values** | `npx getmyenv set --missing` asks for every value not set yet, with hidden input. |
| **Hosting platforms** | `npx getmyenv push vercel`, `push netlify` or `push cloudflare` copies a context with your own platform token. Values are decrypted on your machine. |
| **Cloudflare Workers** | `npx getmyenv run -- npx wrangler dev` runs a Worker locally with no `.dev.vars` file. `push cloudflare` sets Worker secrets from the Wrangler config's environments. |
| **One-time links** | `npx getmyenv handoff STRIPE_SECRET_KEY` makes a link that opens the value once, instead of pasting it in chat. The receiver stores it with `npx getmyenv receive '<link>'`. |
| **Asking for values** | `npx getmyenv collect STRIPE_SECRET_KEY` makes a link that asks someone without an account for a value. Their browser encrypts it to a key only your folder holds. `collect pull` stores it. |
| **Hidden output** | When the app's output goes to a pipe or a file, as it does for an AI agent or in CI, `run` shows `[getmyenv: NAME]` in place of each value. Your own terminal is untouched. Best effort. |
| **Agents on a timer** | `npx getmyenv grant STRIPE_SECRET_KEY --for 30m` lets an AI agent on your machine run the app with that name only, for 30 minutes. The server logs each use. The agent's app still sees the value. |
| **Backups** | `npx getmyenv backup` writes an encrypted file you keep. `restore` brings it back. |
| **Guest projects** | Start without an account. Claim the project later to keep it. |

<p align="center">
  <img src="https://getmyenv.com/screens/requests.png" alt="The Requests table shows the machine web-1 asking for the Production context, with Approve, Trust and Deny buttons." width="900">
</p>

## How the encryption works

<p align="center">
  <img src=".github/assets/readme-encryption.gif" alt="A value moves from your browser or CLI to getmyenv as ciphertext, then to run on your machine, which decrypts it in memory and passes it to your app as environment variables." width="880">
</p>

```mermaid
flowchart LR
  A["Your value<br/>STRIPE_KEY=..."] -->|"AES-256-GCM,<br/>context key"| B["Ciphertext"]
  B --> C[("getmyenv server<br/>stores ciphertext only")]
  C --> D["CLI on a<br/>teammate or server"]
  D -->|"its own sealed<br/>copy of the key"| E["Your app's<br/>environment"]
```

- Your account has a key pair. The private key is encrypted with your Vault password (Argon2id, AES-256-GCM). The server keeps that encrypted blob and the public key.
- Each context has its own key. It is sealed to the public key of each reader: you, each member you shared it with, and each server token.
- Each value is encrypted with AES-256-GCM under its context key, bound to its variable name.
- We cannot recover your Vault password. Your recovery code lets you set a new one and keeps every value.

All of this runs in [`packages/crypto`](packages/crypto), in this repository. Read it, run the tests, and compare it with what ships on npm.

**[The cryptography spec](packages/crypto/SPEC.md)** lists every key, where it lives, every label bound into a ciphertext, and the honest limits. It covers the vault, one-time links, ask links, agent grants and server tokens. Fixed test vectors check it against the code on every build, and you can run them yourself:

```bash
pnpm install && pnpm --filter @getmyenv/crypto test
```
 The full model, including what the service does and does not protect, is in [SECURITY.md](SECURITY.md) and at [getmyenv.com/docs/security](https://getmyenv.com/docs/security).

## For AI agents

Coding agents need to know which variables a project uses. They do not need the values. `npx getmyenv mcp` starts a local MCP server that gives them names and status only, never values.

```json
{ "mcpServers": { "getmyenv": { "command": "npx", "args": ["-y", "getmyenv", "mcp"] } } }
```

Tools: `status`, `list_contexts`, `declare_variables`, `create_guest_project`, `create_context`, `explain_run`, `request_values`, `ask_human_for_values`. When a value is needed, the agent opens a one-time page in your browser on the same machine, and you type each value there. Or it gives you a command, and you type each value in a hidden prompt in your own terminal. Either way the values are encrypted on your machine and never reach the agent through the chat. An app the agent starts with `run` still gets the values. `run` hides them in the output the agent reads, and `grant` limits which names and for how long.

## Commands

| Command | What it does |
| --- | --- |
| `npx getmyenv` | Set up this folder: start as a guest or sign in, import your `.env`, set missing values |
| `run [context] -- <cmd>` | Run a command with a context's variables in its environment |
| `import` | Encrypt a `.env` file and upload it |
| `set` / `unset` | Set or remove values. `set KEY` prompts with hidden input |
| `ls` / `status` | Variable names by context with status, never values |
| `context` | List, create or pick contexts |
| `export` | Write a context to a plaintext `.env`, for tools that need one |
| `push vercel` / `push netlify` / `push cloudflare` | Copy a context to your hosting platform or a Worker's secrets |
| `handoff NAME` / `receive '<link>'` | Send one value to another person through a one-time link, instead of chat. The key is only in the link, never on the server |
| `collect NAME` / `collect pull` | Ask someone without an account for values through a one-time link, then store them |
| `grant NAME...` / `grant end` | Let an AI agent on this machine run the app with chosen names from one context, for a fixed time. Each use is logged |
| `backup` / `restore` | Encrypted backups of your open contexts |
| `guest` / `claim` | Start without an account, claim it later |
| `lock` | Forget every unlocked context key on this machine |
| `mcp` | Local MCP server for AI agents |

Every command and flag: [getmyenv.com/docs](https://getmyenv.com/docs).

## What is in this repository

| Folder | npm package | What it does |
| --- | --- | --- |
| [`packages/cli`](packages/cli) | [`getmyenv`](https://www.npmjs.com/package/getmyenv) | The CLI and its MCP server |
| [`packages/crypto`](packages/crypto) | [`@getmyenv/crypto`](https://www.npmjs.com/package/@getmyenv/crypto) | Key derivation, key sealing and value encryption |
| [`packages/shared`](packages/shared) | [`@getmyenv/shared`](https://www.npmjs.com/package/@getmyenv/shared) | Commands, flags and limits shared by the CLI and the site |

Build and test it yourself. Needs Node 24 or newer and pnpm (`corepack enable`).

```bash
pnpm install
pnpm check    # build, unit tests, and a smoke test of the packed CLI
```

## How this repository works

This is a read-only copy. The CLI is developed together with the getmyenv service in a private repository, and every change to these packages is copied here automatically, after a secret scan and a full build and test.

Releases are published to npm from this repository by the [Publish workflow](.github/workflows/publish.yml), with npm trusted publishing. No npm token is involved, and each version carries a provenance attestation that links it to the commit and workflow run that built it. To check the packages you installed:

```bash
npm audit signatures
```

Issues and ideas are welcome. For a pull request, open an issue first: accepted changes are applied in the main repository and then appear here.

Found a security problem? Please do not open an issue. See [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE). The hosted service runs at [getmyenv.com](https://getmyenv.com). Accounts created during the pilot stay free.

<div align="center">
<br>
<a href="https://getmyenv.com"><b>getmyenv.com</b></a>
</div>
