# personal-knowledge-mcp

A small self-hosted MCP server that lets your AI apps (Claude.ai, ChatGPT, Claude Code, Codex) read your Obsidian notes, and propose edits as GitHub pull requests that you review. Your notes live in a private GitHub repo; you sign in with a passkey; nothing is written until you merge.

It is built for one person with one VPS and one domain. MIT licensed.

```text
Obsidian ──push/pull──> GitHub notes repo (private) <──PR proposals──┐
                               │ clone every 60 s                    │
                               v                                     │
                      notes sidecar (git) ──volume, read-only──┐     │
                                                               v     │
 AI app ──HTTPS──> Traefik ──/mcp──────────────────> MCP server ─────┘
    │                 └──everything else──> Pocket ID (passkey sign-in, issues tokens)
    └── sign in at Pocket ID, send the token to /mcp
```

## Features

- Four read tools: `search_notes`, `read_note`, `get_related_notes`, `get_profile_context`.
- `propose_note_change` (optional): opens a PR on your notes repo; you merge it.
- OAuth 2.1 with Pocket ID: only your account can read, scope `knowledge:read`.
- Pocket ID is configured for you: a one-time `setup` service creates ready-made clients for Claude.ai, ChatGPT, Claude Code and Codex, so connecting an app is pasting a URL and a client ID.
- One hostname, automatic HTTPS, per-IP rate limits, read-only note mount.
- Notes are plain Markdown with optional frontmatter (`type`, `visibility`, `tags`...). A merge shows up for agents in about 90 seconds.
- A ready-made skill for Claude Code, Codex and Claude.ai, and a prompt to export what ChatGPT knows about you into notes.

## What it is not

- Not multi-user: exactly one owner account is accepted.
- No direct writes: agents cannot edit or delete notes, only open PRs.
- Not a sync service or editor: Obsidian and Git do that.
- Not audited: see the [known limits](docs/security.md).

## Try it locally (no accounts)

Needs Node 24 and pnpm 10.

```sh
pnpm install --frozen-lockfile
pnpm demo
```

This runs a scripted client against the fictional notes in `example-vault/`. `pnpm start` serves the same vault over stdio (set `VAULT_ROOT` to use your own folder).

## Deploy for real

Follow [docs/setup.md](docs/setup.md): VPS with Docker, a domain, Pocket ID, a private GitHub repo with two tokens. Then connect your apps with [docs/clients.md](docs/clients.md).

## Docs

- [Setup](docs/setup.md): zero to working, including troubleshooting.
- [Connecting AI apps](docs/clients.md): Claude.ai, ChatGPT, Claude Code, Codex, the skill.
- [Writing notes](docs/notes.md): format, visibility, limits, how proposals work.
- [Security](docs/security.md): trust boundaries and known limits.
- [skills/personal-knowledge/SKILL.md](skills/personal-knowledge/SKILL.md): the agent skill.

## Verification status

Tested in production (Coolify deployment, real domain, real notes) with the code this release was extracted from:

- Reads from Codex, Claude Code, Claude.ai and ChatGPT.
- A PR proposal opened by Claude Code.

This release then removed unused features, simplified configuration and added the `setup` service. It passes the full test suite and a local end-to-end run against a real Pocket ID 2.19.3: setup configured Pocket ID, then a scripted browser flow signed in through each of the four predefined clients (with each app's real callback URL) and the server accepted every token; an unregistered callback was refused, and removing `STATIC_API_KEY` revoked the key. That run used a self-signed certificate and claimed `/setup` with the same request the page sends, but without registering a passkey (WebAuthn needs a real browser). It has not yet been redeployed to production, and no real Claude, ChatGPT or Codex app has signed in through the predefined clients.

Not tested on a real deployment:

- `compose.traefik.yaml` (plain Docker): smoke-tested locally, never with a real certificate.
- Proposals from Claude.ai, ChatGPT and Codex.
- ChatGPT Plus may expose developer-mode connectors as read-only, so proposals may be unavailable there.

The unit, security and integration tests run with `pnpm check`.

## License

[MIT](LICENSE).
