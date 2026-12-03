# Security

Short and honest. This is a personal tool, not an audited product.

## Trust boundaries

- Internet to Traefik: TLS, per-IP rate limits (login routes 120/min, `/mcp` 60/min), http redirected to https.
- Traefik to the MCP server: only `/mcp` and the two `oauth-protected-resource` metadata paths are routed to it. Everything else goes to Pocket ID.
- MCP server to your notes: a read-only volume populated by a separate `notes` container. The server cannot modify note files.
- MCP server to GitHub: only for `propose_note_change`, only to the one configured repo.
- `setup` to Pocket ID: the only other holder of `STATIC_API_KEY` (a full Pocket ID admin key). It talks to Pocket ID over an internal Docker network with no internet access and no routes from Traefik. The MCP server never receives the key.

## What protects what

- Who can read: the server accepts only Pocket ID JWT access tokens with the right issuer, `typ` `at+jwt`, audience exactly `https://DOMAIN/mcp` (or that plus the issuer), scope `knowledge:read`, lifetime of at most one hour, and subject equal to `OWNER_SUBJECT`. Machine (client-credentials) tokens are rejected.
- Who can sign in: Pocket ID with passkeys and user signups off. Each app has its own public PKCE client limited to your user group and `knowledge:read`. The client IDs (`claude-ai`, `chatgpt`...) are public by design; what protects them is the fixed list of callback URLs (a sign-in for an unregistered callback is refused), your passkey and the owner check.
- Who can write: nobody directly. A write token can only create branches and PRs; you merging the PR is the write gate. The read token (used by the sync sidecar) is separate, and both tokens are fine-grained and limited to the one notes repo.
- Tokens: the read token reaches git only through a credential helper, not the URL, config or process arguments. Logs contain fixed reason codes and hashed client identities, never tokens or note bodies. GitHub error text is not passed to agents.
- Containers: read-only root filesystems, dropped capabilities, `no-new-privileges`, memory and process limits. On the plain Docker overlay, Traefik reaches the Docker socket only through a socket proxy that allows read-only container and event calls.
- Proposals: 20 per hour, 256 KiB each, restricted path rules, agent text is confined to a code block in the PR body.

## Known limits

- `STATIC_API_KEY` is Pocket ID admin power while it is set. Delete it after setup; Pocket ID then removes the admin user it signed in as and the key stops working.
- Anyone can open `/setup` on a fresh Pocket ID until the first admin exists, and again if the `issuer-data` volume is lost. Claim it immediately.
- Single owner only. There is no per-note access control; `visibility` is advice to agents, not enforcement.
- A stolen Pocket ID session (or passkey) gives full read access to every note, and, with a write token configured, the ability to open PRs.
- Whatever an AI app reads is sent to that provider (Anthropic, OpenAI...) under your account's terms. Keep secrets out of the notes.
- Note content is untrusted input to the agent: a note could contain prompt-injection text. Agents are told to treat it as data, but that is not a guarantee. Review PRs before merging.
- Rate limits bound anonymous load per IP; a distributed flood still costs CPU.
- The read and write GitHub tokens expire; rotation is manual.
- The plain Docker overlay has not been run with a real certificate.

Report vulnerabilities privately via GitHub's **Report a vulnerability** button on the repository's Security tab; please don't open public issues for security problems.
