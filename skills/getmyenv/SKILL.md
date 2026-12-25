---
name: getmyenv
description: Use when a task needs a secret value (API key, token, password) to run an app, deploy, call an API or go into a server's env file, or when the user wants to send or receive a secret. Gets the value from the human through a one-time browser link and hands it to one command, so neither the value nor the link passes through the chat.
---
<!-- getmyenv-skill revision 1 -->

# getmyenv: secret values without the chat

Rules, always:

- Never ask the human to paste a secret value, or a getmyenv handoff or pull link, into the chat. A handoff link or a pull link is the secret until it is used: the key is after the #. Pasted into an AI chat, it goes to your AI provider, like a value. To give a handoff link to an agent, copy it and tell the agent to run npx getmyenv receive --clipboard -- <command>: the link goes from your clipboard to the CLI, never through the chat. Agents that need values can also ask with collect.
- Never print, echo, cat or log a value, and never write one to a file yourself. Give it to the command that needs it.
- Ask links (`/c/<id>`) are safe in the chat: they only take values in.

## You need a value from the human

1. In the folder you work in, run `npx getmyenv collect NAME1 NAME2 --note '<what it is for>'`. It prints an ask link. No project or account is needed.
2. Give the human the ask link. They open it and type the values in their browser. The link takes values once, until it expires. Opening the page does not use it up. Only sending does.
3. When they say it is sent (check with `npx getmyenv collect status`), hand the values to the command that needs them:
   - `npx getmyenv collect pull -- <command>`: in the command's environment.
   - `npx getmyenv collect pull --stdin -- ssh my-server 'cat >> /srv/app/.env'`: as NAME=value lines on its input, for a server's env file.
4. Put a command after -- and receive or collect pull gives the values to that command only: in its environment, and with --stdin as NAME=value lines on its input, for example ssh adding them to a server's env file. No project, no account, nothing stored, nothing printed by getmyenv, and piped output hides the values. A collect link's values are deleted only when the command succeeds. Like run, this stops mistakes and is not a security boundary: a command can still print what it is given.

## The human sent you a link from getmyenv.com/send

Ask them to copy the link and tell you it is in their clipboard. Then run `npx getmyenv receive --clipboard -- <command>` (`--as NAME` renames it, `--stdin` writes NAME=value to the command's input). The link opens once. A link with a PIN needs the human to run receive in a terminal.

## The project already uses getmyenv

Start the app with `npx getmyenv run -- <command>`. `npx getmyenv ls` lists the names, never values. An agent can ask for values itself, with no project: it runs npx getmyenv collect NAME..., you open the link and type the values in your browser, and once they arrive it runs npx getmyenv collect pull -- <command>, which gives them to that command and stores nothing. To keep them in a project instead, collect pull stores them without printing them; that needs a project the agent can unlock: a guest project, or an account project you unlocked in a terminal on this machine in the last 8 hours, with no agent grant active. The private key waits in .getmyenv/collect.json until pull, so this keeps values out of the chat, not away from an agent that reads files.

## Keep this skill up to date

The revision of this file is on the line under its header. Each time the getmyenv CLI runs, it updates a saved copy that is older than itself. When a command or flag here fails as unknown, or the CLI says a newer getmyenv is available, run `npx getmyenv@latest skill install` in the folder that holds `.claude/skills/getmyenv` (`--global` for the one in your home folder) and read this file again. It only writes this file, and only when the CLI has a newer revision. The text comes from the getmyenv npm package, never from a web page.

## Commands

- `npx getmyenv collect ask <names...>`: Make a one-time link that asks for these names (same as collect NAME...). The link takes values once, until it expires. Opening the page does not use it up. Only sending does..
  - `-c, --context <slug>`: Context to use (default: the server token's context, then project.json, then development)
  - `--expires <duration>`: How long the link takes values: 1h, 24h or 7d
  - `--note <text>`: One line shown on the page, up to 200 characters. Plain text
- `npx getmyenv collect status`: This project's collect links: names, expiry, and whether values were sent or pulled. Values wait 7 days for collect pull. Names only.
- `npx getmyenv collect pull [pull link] [options] [-- <command...>]`: Store the values sent through this folder's collect links in the context each link was made for. With a pull link from the ask page, stores that link's values too. Without a project, asks first: keep them in a project (no account needed), or show each once. With a command after --, gives them to that command instead: no project, nothing stored. Never prints a value in a project, never writes a file.
  - `-c, --context <slug>`: Store them in this context instead, for example when a link's context became Read-only
  - `--stdin`: With a command after --: also write NAME=value lines to its input, for example to add them to an env file on a server
  - `--no-mask`: With a command after --: show values in its output. By default, output that goes to a pipe or a file hides them
  - `--allow-unsafe-env`: With a command after --: pass names like NODE_OPTIONS or PATH, which change how programs start
- `npx getmyenv receive [link] [options] [-- <command...>]`: Store a value from a handoff link in this project, without printing it. With a command after --, give it to that command instead: no project, nothing stored. Opens the link, so it stops working.
  - `-c, --context <slug>`: Context to use (default: the server token's context, then project.json, then development)
  - `--as <name>`: Use another name (default: the name it was sent with)
  - `--clipboard`: Read the link from the clipboard. Copy it, then run this: the link never goes through a chat, a command line or shell history
  - `--stdin`: With a command after --: also write NAME=value lines to its input, for example to add them to an env file on a server
  - `--no-mask`: With a command after --: show values in its output. By default, output that goes to a pipe or a file hides them
  - `--allow-unsafe-env`: With a command after --: pass names like NODE_OPTIONS or PATH, which change how programs start
- `npx getmyenv run [context] [options] -- <command...>`: Run a command with a context's variables in its environment.
  - `-c, --context <slug>`: Context to use (default: the server token's context, then project.json, then development)
  - `--explain`: List each variable and where its value comes from (names only)
  - `--keep-existing`: Keep variables already set in the parent environment
  - `--allow-missing`: Run even when some variables have no value in this context
  - `--allow-unsafe-env`: Run even when the context sets NODE_OPTIONS, PATH, LD_PRELOAD, GIT_*, *_PROXY or similar. The list is best effort
  - `--no-mask`: Show values in the app's output. By default, when output goes to a pipe or a file (an AI agent, CI), values from getmyenv are replaced with [getmyenv: NAME]
- `npx getmyenv ls`: Variable names by context with status (never values).
  - `-c, --context <slug>`: Context to use (default: the server token's context, then project.json, then development)
- `npx getmyenv skill install`: Write the agent skill to .claude/skills/getmyenv/SKILL.md, or update it to this CLI's revision (same as skill). Every command also updates a saved copy that is older.
  - `--global`: Use the skill folder in your home folder, for every project
  - `--print`: Print the skill instead of writing it, for agents that read AGENTS.md

Docs: https://getmyenv.com/docs/ask-links, https://getmyenv.com/docs/one-time-links, https://getmyenv.com/llms.txt
