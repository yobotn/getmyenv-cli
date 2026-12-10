# getmyenv cryptography spec

How getmyenv encrypts every value: which keys exist, where each one lives, and what getmyenv's server sees. Format version 3: key shares and the member and server token keys they go to are signed, and vault values can be bound to their context. Clients still read what format 2 wrote.

This file is checked on every build. `src/vectors.test.ts` fails when a label or parameter here differs from `src/spec.ts`, and `src/spec.ts` is checked against the code with fixed test vectors. The same spec, with diagrams, is at [getmyenv.com/security/spec](https://getmyenv.com/security/spec).

Report a problem: security@getmyenv.com. See [SECURITY.md](../../SECURITY.md).

## Primitives

| Use | Primitive |
| --- | --- |
| Encrypt a value or a key | AES-256-GCM, 12-byte random nonce, 16-byte tag (NIST SP 800-38D) |
| Seal a key to a public key | X25519-HKDF-SHA256-AES-256-GCM (X25519, then HKDF-SHA256, then AES-256-GCM) |
| Turn a password into a key | argon2id (RFC 9106) |
| Identify a machine | Ed25519 signatures. It never decrypts anything. |
| Sign key shares and the keys they go to | Ed25519, with a key derived from the holder's X25519 private key |
| Randomness | `crypto.getRandomValues` |

Libraries: `@noble/ciphers`, `@noble/curves`, `@noble/hashes` and `hash-wasm`. No custom primitives.

Every key is 32 bytes. Every salt for Argon2id is 16 random bytes.

## Labels

Each ciphertext is bound to where it belongs. AES-GCM additional data (AAD) and HKDF info strings carry that binding, so a ciphertext moved to another name, context, request or recipient fails to decrypt.

AES-GCM additional data:

| Ciphertext | AAD |
| --- | --- |
| A vault value (version 3) | see below |
| A value from a link, an ask link or a grant, or a vault value written before version 3 | `getmyenv:v2:secret:<NAME>` |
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
| A holder's Ed25519 signing key, from its X25519 private key, empty salt | `getmyenv:v3:sign` |

The seal's HKDF salt is `ephemeralPublicKey || recipientPublicKey`. Public keys are standard base64 inside labels.

A vault value (payload `version` 3) has this AAD, where `\n` is one newline byte and numbers are decimal:

```
getmyenv:v3:secret\n<CONTEXT_ID>\n<KEY_VERSION>\n<NAME>
```

`KEY_VERSION` is the context's key version, which goes up each time its key is replaced. A version 3 value cannot be moved to another context or served under an older key. Readers open version 2 and version 3. Clients write version 3 once the oldest CLI the API accepts (`MIN_CLI_VERSION`) is 1.7.0 or later, because older CLIs read version 2 only. It is 1.7.0, so the dashboard and CLI 1.7.1 and later write version 3. The switch is in the client code, not in a server response: CLI 1.7.0 still writes version 2. A version 2 value is bound to its name and its context key only, until it is written again.

## Signed key shares

Every holder of an X25519 private key (an account, a guest project, a server token) derives an Ed25519 signing key: the seed is HKDF-SHA256 of the private key, empty salt, info `getmyenv:v3:sign`, 32 bytes. The holder can always compute its own signing public key, so checking its own shares needs nothing from the server.

Each context key share is stored with `signerPublicKey` and `signature`, an Ed25519 signature over these UTF-8 lines joined by `\n`:

```
getmyenv:v3:share\n<CONTEXT_ID>\n<KEY_VERSION>\n<RECIPIENT_PUBLIC_KEY>\n<SEALED_KEY_HASH>
```

`SEALED_KEY_HASH` is base64 SHA-256 of the sealed key as JSON with its fields in this order and no spaces: `version`, `algorithm`, `ephemeralPublicKey`, `nonce`, `ciphertext`. Keys are standard base64.

The owner vouches for a member's public key after comparing its fingerprint with the member, and for a server token's public key when making the token:

```
getmyenv:v3:member\n<PROJECT_ID>\n<USER_ID>\n<MEMBER_PUBLIC_KEY>
getmyenv:v3:token\n<PROJECT_ID>\n<CONTEXT_ID>\n<TOKEN_PUBLIC_KEY>
```

A token's key is new and random, so the project, context and key name it; the token id does not exist yet when the browser signs.

Who a client accepts as signer:

1. Its own shares (an account to itself, a guest project to itself): its own signing key. A client also signs, with its own key, the shares it accepted, so later checks need only that key.
2. A member's shares: the project owner's signing key. The member's device keeps the owner keys it accepted, per server and project: the CLI in its config folder, the browser in local storage. The first owner key is taken on first use. A different one is refused until the human accepts it in a terminal or a dialog that shows both fingerprints, for example after the owner reset their vault or handed over the project.
3. A server token's share: the owner signing key inside the token, which since format 3 is `<auth part>.<private key>.<owner signing key>`, base64url.
4. When the owner seals to members or server tokens (sending keys, a new key for a context, a transfer), the browser seals only to keys with a valid attestation by its own signing key. It never seals to a list as the server serves it.

The server checks that each signature it stores is valid for the stated signer, to catch client bugs. It is never the reason a client trusts a share.

Shares written before format 3 carry no signature. A client accepts them until it has seen a signed share for that context, then signs them with its own key. From then on that device refuses an unsigned share for that context.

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

A grant limits a well-behaved agent only. Any program that runs as the same OS user can fake a terminal, read the OS keychain after any unlock, or use a later unlock from another checkout.

## Server tokens

A server token is `<auth part>.<private key as base64url>.<owner signing key as base64url>`. Only the auth part is sent to the server. The private key opens that token's own sealed copy of a context key, and the CLI opens it only when the owner signing key in the token signed it. Tokens made before format 3 have two parts and cannot check the signer; CLIs older than 1.7.0 cannot read three-part tokens.

## Backups

A backup holds the encrypted values, the context keys sealed to the account's public key, and both wraps of the private key. It opens with the Vault password or the recovery code that was current when it was made. Each context records its key version, so version 3 values open offline.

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
- The dashboard and the `/send` and `/ask` pages run JavaScript served by getmyenv. A compromised server could serve code that leaks what you type. The CLI comes from npm, not from the getmyenv server, so a compromised server cannot change it. It trusts the npm package instead. Pin a version to choose which code runs.
- Your own public key is checked against your private key, in the CLI and the dashboard, so a changed server record cannot redirect your keys. A member's public key still comes from the server: before you share keys with a member, compare the key fingerprint in Members with the one they see under their own Members tab.
- Context keys go to a member automatically only when the owner's browser verifies its own signature over the member's current public key, made when the owner confirmed the fingerprint, and Read-only context keys only by an explicit owner action.
- Clients from format 3 sign every key share they write and open a share only from a signer they accept (see Signed key shares). A compromised server can no longer give the CLI or the dashboard a context key it chose for a context that device has seen signed, add a recipient to a key rotation, or swap a confirmed member's or server token's public key. It can still withhold shares, values and members, serve old data, and refuse requests.
- Trust on first use remains. A server that is already compromised before a device first opens a context in format 3 can plant a key then: an unsigned share for an unmarked context is accepted and signed by the device, and a member's device takes the first owner signing key it sees. Compare fingerprints when a dialog or prompt asks.
- The dashboard checks signatures in JavaScript served by getmyenv, so a compromised server that also serves changed code gets around every check in the browser. The CLI comes from npm, not from the getmyenv server, so a compromised server alone cannot change its checks. It trusts the npm package instead. Pin a version to choose which code runs.
- A key rotation gives no new key to members whose key the owner has not confirmed since signing started, and drops server tokens made before format 3. Their owner confirms the member again or makes a new token.
- The server takes only signed shares: `MIN_CLI_VERSION` is 1.7.0, so CLIs that write unsigned shares are refused. Shares written before may be unsigned. A device that has seen a context signed refuses those shares.
- Values written before version 3, or by CLI 1.7.0, are bound to their name and context key only (version 2) until they are written again. Version 3 also binds the context id and key version.
- The app that `run` starts gets readable values, and so does anything that can read that process, including an AI agent with a shell on the same machine.
- A one-time link is a bearer secret until it is opened. Anyone who has the full link first can open it. The PIN exists for that case.
- An ask link is a bearer secret until values are sent. Anyone who has the full link can send values first, and the asker cannot tell who sent them. `collect pull` shows the names and when they were sent, and in a terminal asks before storing them.
- No independent audit yet. This spec, the test vectors and the open source code are the evidence.
