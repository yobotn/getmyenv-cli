# getmyenv cryptography spec

How getmyenv encrypts every value: which keys exist, where each one lives, and what getmyenv's server sees. Format version 2.

This file is checked on every build. `src/vectors.test.ts` fails when a label or parameter here differs from `src/spec.ts`, and `src/spec.ts` is checked against the code with fixed test vectors. The same spec, with diagrams, is at [getmyenv.com/security/spec](https://getmyenv.com/security/spec).

Report a problem: security@getmyenv.com. See [SECURITY.md](../../SECURITY.md).

## Primitives

| Use | Primitive |
| --- | --- |
| Encrypt a value or a key | AES-256-GCM, 12-byte random nonce, 16-byte tag (NIST SP 800-38D) |
| Seal a key to a public key | X25519-HKDF-SHA256-AES-256-GCM (X25519, then HKDF-SHA256, then AES-256-GCM) |
| Turn a password into a key | argon2id (RFC 9106) |
| Identify a machine | Ed25519 signatures. It never decrypts anything. |
| Randomness | `crypto.getRandomValues` |

Libraries: `@noble/ciphers`, `@noble/curves`, `@noble/hashes` and `hash-wasm`. No custom primitives.

Every key is 32 bytes. Every salt for Argon2id is 16 random bytes.

## Labels

Each ciphertext is bound to where it belongs. AES-GCM additional data (AAD) and HKDF info strings carry that binding, so a ciphertext moved to another name, context, request or recipient fails to decrypt.

AES-GCM additional data:

| Ciphertext | AAD |
| --- | --- |
| A value | `getmyenv:v2:secret:<NAME>` |
| The account private key, wrapped with the Vault password | `getmyenv:v2:userkey` |
| The account private key, wrapped with the recovery code | `getmyenv:v2:recoverykey` |
| A context key sealed to a reader | `getmyenv:v2:ctxkey:<CONTEXT_ID>:<RECIPIENT_PUBLIC_KEY>` |
| An ask link's value key sealed to the asker | `getmyenv:v2:collect:<REQUEST_ID>:<RECIPIENT_PUBLIC_KEY>` |
| A random challenge sealed to a key holder, to prove they hold the private key | `getmyenv:v2:keyproof:<RECIPIENT_PUBLIC_KEY>` |

HKDF-SHA256 info strings:

| Derived key | Info |
| --- | --- |
| The key that opens a seal | `getmyenv:v2:seal` |
| A PIN link's value key | `getmyenv:v2:handoff-pin:key:<PIN>` |
| A PIN link's verifier | `getmyenv:v2:handoff-pin:verifier:<PIN>` |

The seal's HKDF salt is `ephemeralPublicKey || recipientPublicKey`. Public keys are standard base64 inside labels.

## The vault

1. At sign-up the device makes an X25519 key pair for the account.
2. The Vault password goes through argon2id with memory 65536 KiB, 3 iterations, parallelism 1, and a 16-byte random salt. The result wraps the private key with AES-256-GCM and the `getmyenv:v2:userkey` AAD.
3. Each context has a random 32-byte key. It is sealed to each reader's public key: you, each member, each server token. A seal uses a new ephemeral X25519 key, HKDF-SHA256 over the shared secret, and AES-256-GCM.
4. Each value is encrypted with AES-256-GCM under its context key, with the variable name in the AAD.
5. The recovery code is 128 random bits plus a checksum byte. It wraps the same private key a second time, with argon2id at memory 19456 KiB, 2 iterations, parallelism 1. That is the lowest cost we accept, which is enough for a random 128-bit secret.

The server stores the wrapped private key, the sealed context keys, the encrypted values, and names: projects, contexts, variables and activity. It never receives the Vault password, the recovery code, a private key, a context key or a readable value.

The CLI keeps unlocked context keys in the OS keychain for a limited time. The dashboard keeps them in the tab's memory.

## One-time links (`/send`, `handoff`)

1. The sender's browser or CLI makes a random 32-byte key K.
2. It encrypts the value with K, bound to the variable name.
3. The link is `https://getmyenv.com/h/<id>#<K as base64url>`. Browsers never send the part after `#` to a server.
4. The page reads K from the fragment, removes it from the address bar, asks the server for the ciphertext with a POST, and decrypts in the browser. A link preview that only GETs the page cannot use it up.
5. The server deletes the ciphertext when it is opened, or when the link expires.

With a PIN:

- The value key is HKDF-SHA256(K, info `getmyenv:v2:handoff-pin:key:<PIN>`). The link alone cannot decrypt.
- The server stores SHA-256 of a verifier, HKDF-SHA256(K, info `getmyenv:v2:handoff-pin:verifier:<PIN>`), and releases the ciphertext only to a request that sends the same verifier.
- Too many wrong PINs delete the ciphertext. A 6-digit PIN could not resist an offline search, which is why the server holds the ciphertext back until the PIN is right. The server never learns K or the PIN, and cannot test PINs without K.

## Ask links (`/ask`, `collect`)

1. The asker's browser or CLI makes an X25519 key pair. The private key stays with the asker: in the pull link's fragment for `/ask`, or in `.getmyenv/collect.json` for the CLI.
2. The link the other person gets holds the request id, and the asker's public key after `#`. It never holds the private key.
3. Their browser makes a random 32-byte value key, encrypts each value with it, bound to the name, and seals the value key to the asker's public key with the `getmyenv:v2:collect:<REQUEST_ID>:<RECIPIENT_PUBLIC_KEY>` AAD.
4. The asker pulls the ciphertext with a 32-byte pull secret. The server stores only its SHA-256.
5. The asker opens the seal and the values locally. The server deletes the ciphertext after the pull, or when it expires.

## Values typed for an agent (`request_values`)

The local MCP server opens a page on `127.0.0.1` with a random 32-byte token in its path. It answers only that host and token, and works once. The human types the values there. The CLI encrypts them under the context key on the same machine, as in the vault. The agent gets names and status back, never a value.

## Agent grants

`grant` encrypts only the chosen values with a new random key. The key stays on the machine in `.getmyenv/grant.json`. The server stores the ciphertext, refuses it after the grant ends, and never has the key.

## Server tokens

A server token is `<auth part>.<private key as base64url>`. Only the auth part is sent to the server. The private key opens that token's own sealed copy of a context key.

## Backups

A backup holds the encrypted values, the context keys sealed to the account's public key, and both wraps of the private key. It opens with the Vault password or the recovery code that was current when it was made.

## Test vectors

`src/vectors.ts` holds fixed inputs and the exact outputs for each flow above: the vault wrap, a sealed context key and a value, a one-time link, a link with a PIN, and an ask link. They were built from the raw primitives and the labels in `src/spec.ts` (`scripts/gen-vectors.ts`). `src/vectors.test.ts` opens each one with the package API.

To check them yourself:

```bash
git clone https://github.com/yobotn/getmyenv-cli
cd getmyenv-cli
pnpm install
pnpm --filter @getmyenv/crypto test
```

## Limits

Honest limits of this design:

- Names are not encrypted: projects, contexts, variable names and times are visible to the server.
- The dashboard and the `/send` and `/ask` pages run JavaScript served by getmyenv. A compromised server could serve code that leaks what you type. The CLI does not have this exposure, since its code is on your machine.
- Your own public key is checked against your private key, in the CLI and the dashboard, so a changed server record cannot redirect your keys. A member's public key still comes from the server: before you share keys with a member, compare the key fingerprint in Members with the one they see under their own Members tab.
- The app that `run` starts gets readable values, and so does anything that can read that process, including an AI agent with a shell on the same machine.
- A one-time link is a bearer secret until it is opened. Anyone who has the full link first can open it. The PIN exists for that case.
- No independent audit yet. This spec, the test vectors and the open source code are the evidence.
