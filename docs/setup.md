# Setup

From zero to "my AI apps can read my notes". Replace `DOMAIN` with your hostname (for example `knowledge.example.com`) everywhere.

Order matters. The short version: deploy with `DOMAIN` and two keys, claim Pocket ID, copy your user ID from the `setup` log, then add the notes repo, remove the admin key and redeploy.

## 1. Prerequisites

- A VPS with Docker and Docker Compose, reachable on ports 80 and 443.
- A (sub)domain with an A record pointing at the VPS. Use a dedicated hostname: Pocket ID and the MCP server share it.
- A GitHub account.
- The Obsidian app, if you want to edit notes.

## 2. Deploy the stack (first pass)

Three values are needed now (plus `ACME_EMAIL` and `PROXY_NETWORK` on plain Docker):

```sh
DOMAIN=knowledge.example.com
POCKET_ID_ENCRYPTION_KEY=<output of: openssl rand -base64 32>
STATIC_API_KEY=<output of: openssl rand -hex 32>
```

Keep the encryption key; losing it breaks Pocket ID's database. `STATIC_API_KEY` is a temporary Pocket ID admin key used only by the `setup` service; you remove it in step 6. `.env.example` lists every variable.

### Path A: plain Docker (compose.traefik.yaml)

This overlay adds its own Traefik (with Let's Encrypt) and a docker-socket-proxy. Ports 80 and 443 must be free.

```sh
git clone <this repo> && cd personal-knowledge-mcp
cp .env.example .env    # edit: DOMAIN, POCKET_ID_ENCRYPTION_KEY, STATIC_API_KEY, PROXY_NETWORK=knowledge-proxy, ACME_EMAIL
docker compose -f compose.yaml -f compose.traefik.yaml up -d --build
```

`PROXY_NETWORK` can be any name; the overlay creates it. The overlay has been tested locally, not yet with a real certificate. Expect to watch `docker compose logs traefik` during the first issuance.

### Path B: Coolify

Use `compose.yaml` alone. Coolify already runs Traefik.

1. New resource, Docker Compose, from this Git repository. Base directory `/`, compose file `/compose.yaml`.
2. Compose mode: Raw (deploy the file as-is). Leave the Domains field empty: the labels in the file set the hostname. Disable deploy-on-push if you do not want surprise redeploys.
3. Environment Variables: add `DOMAIN`, `POCKET_ID_ENCRYPTION_KEY` and `STATIC_API_KEY`. Keep `PROXY_NETWORK=coolify` and `CERT_RESOLVER=letsencrypt` unless your Coolify proxy differs. Mark variables as runtime only (uncheck build-time): the image build needs none of them, and that keeps the keys out of build arguments.
4. Leave the start command blank so Coolify uses its default. (A custom start command ran against the wrong `.env` in our testing.)
5. Deploy. The `knowledge` image builds from the Dockerfile on the server.

## 3. Claim Pocket ID immediately

A fresh Pocket ID serves `/setup` to anyone until the first admin exists.

1. Open `https://DOMAIN/setup` right after the deploy is up and create your admin account with a passkey.
2. If the `issuer-data` volume is ever lost, `/setup` reopens. Redo this step at once. The MCP server stays safe because the owner ID will not match the new account.

Keep **Enable User Signups** disabled (Application Configuration → User Creation; the default).

## 4. Read the setup output

The `setup` service configures Pocket ID for you as soon as your account exists. Open its log (plain Docker: `docker compose logs setup`; Coolify: the `setup` container's logs):

```text
setup: Pocket ID is configured.
setup: OWNER_SUBJECT=3f6c...-...
setup: MCP server URL: https://DOMAIN/mcp
setup: Claude.ai client ID: claude-ai
setup: ChatGPT client ID: chatgpt
setup: Claude Code client ID: claude-code
setup: Codex client ID: codex
```

Copy the `OWNER_SUBJECT` value. The server accepts only tokens whose subject equals it.

What setup created (all visible in the Pocket ID admin UI, and safe to run again):

- User group `knowledge-owners`, with you in it.
- API `https://DOMAIN/mcp` with one permission, `knowledge:read`.
- Four OIDC clients (`claude-ai`, `chatgpt`, `claude-code`, `codex`): public, PKCE, restricted to `knowledge-owners`, user-delegated access to `knowledge:read`, and each app's callback URL already registered.

If the log says `waiting for you to claim https://DOMAIN/setup`, finish step 3. If it shows an error, fix it and redeploy; setup only adds what is missing.

## 5. Notes repository and tokens

1. Create a private GitHub repo (for example `my-notes`), default branch `main`. Add a first commit (a `README.md` is enough, or see [notes.md](notes.md) for a layout).
2. Create two fine-grained personal access tokens, each limited to that one repository:
   - Read token: Contents read-only. This is `NOTES_READ_TOKEN`.
   - Write token (optional): Contents read and write, Pull requests read and write. This is `NOTES_WRITE_TOKEN` and enables `propose_note_change`. Skip it for a read-only setup.
3. Set the variables:

```sh
NOTES_REPO_URL=https://github.com/<you>/<notes>.git
NOTES_READ_TOKEN=<read token>
NOTES_WRITE_TOKEN=<write token or empty>
NOTES_BRANCH=main
```

Set an expiry on both tokens and put a reminder in your calendar.

## 6. Redeploy

Change the variables:

- Set `OWNER_SUBJECT` to the value from step 4.
- Add the `NOTES_*` values from step 5.
- **Delete `STATIC_API_KEY`** (or leave it empty). On the next start Pocket ID removes the admin user that key signed in as, and `setup` logs `STATIC_API_KEY is not set; nothing to do.`

Plain Docker: `docker compose -f compose.yaml -f compose.traefik.yaml up -d` (changed variables recreate the containers). Coolify: save the variables and redeploy.

The `notes` sidecar clones the repo within about a minute, then fetches every 60 seconds. The server re-indexes within about 30 seconds of a change, so a merged PR is visible to agents in about 90 seconds.

## 7. Verify

```sh
# No token: must be 401
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://DOMAIN/mcp
# Discovery metadata: JSON with "resource": "https://DOMAIN/mcp" and "authorization_servers": ["https://DOMAIN"]
curl -s https://DOMAIN/.well-known/oauth-protected-resource/mcp
# Plain HTTP redirects to HTTPS (a 301/308 redirect)
curl -s -o /dev/null -w '%{http_code}\n' http://DOMAIN/mcp
```

Check that notes sync. Plain Docker: `docker compose exec notes git -C /vault log -1 --oneline` should show your notes repo's latest commit. Coolify: open the `notes` container's terminal/logs in Coolify and run the same command, or ask an agent to `search_notes` for a word in your notes.

Then connect an app from [clients.md](clients.md) and ask it to read a note.

Tracing a failure: `docker compose logs knowledge` (on Coolify, the container logs in the UI) and `docker compose logs notes`.

## 8. Obsidian

Clone your notes repo to your computer and open the folder as an Obsidian vault. Install the Obsidian Git community plugin and enable automatic pull and push. Agents never write directly: they open pull requests, which you merge on GitHub and your Obsidian pulls down.

## Troubleshooting

| Symptom                                                                  | Likely cause and fix                                                                                                                                                                    |
| ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Browser shows a Coolify/Traefik 503 page                                 | Stack is restarting, or no router matches. Wait a minute, then check `DOMAIN` equals the hostname you are visiting and the containers are healthy.                                      |
| Pocket ID says "not in allowed groups"                                   | You are not in `knowledge-owners` (the `setup` log shows whether it finished), or the client's allowed group was changed.                                                               |
| `setup` log: "More than one Pocket ID user exists"                       | Set `OWNER_SUBJECT` to your user ID (Administration → Users → your user; the ID is the last part of the URL) and redeploy.                                                              |
| Endless 401 after signing in                                             | `OWNER_SUBJECT` unset or wrong (startup warning), or token audience mismatch. See reason codes below.                                                                                   |
| 503 from `/mcp` when authenticated                                       | The server could not fetch `https://DOMAIN/.well-known/jwks.json` from inside the container (DNS or hairpin routing to the public name). Check `docker compose logs knowledge` and DNS. |
| Tools return empty results or old notes                                  | `docker compose logs notes`: wrong URL or token, or expired token ("notes sync failed"). Until both `NOTES_REPO_URL` and `NOTES_READ_TOKEN` are set, the vault is empty.                |
| `propose_note_change` missing                                            | `NOTES_WRITE_TOKEN` is empty, or the client does not expose write tools (some ChatGPT plans).                                                                                           |
| `knowledge` exits at startup, "DOMAIN is not set"                        | `DOMAIN` is missing from the runtime variables. Pocket ID likewise exits with "ENCRYPTION_KEY must be at least 16 bytes long" when `POCKET_ID_ENCRYPTION_KEY` is missing.               |
| `knowledge` exits at startup, "NOTES_REPO_URL is not a GitHub HTTPS URL" | With a write token set, `NOTES_REPO_URL` must look like `https://github.com/<you>/<notes>.git`.                                                                                         |

`auth_rejected` log lines carry one reason code and never the token:

| Code             | Meaning                                                                                                  |
| ---------------- | -------------------------------------------------------------------------------------------------------- |
| `missing_token`  | Request had no Authorization header: normal for anonymous probes and for a client's first request.       |
| `wrong_owner`    | Token subject is not `OWNER_SUBJECT` (or is a machine token). Fix `OWNER_SUBJECT`.                       |
| `wrong_audience` | Audience is not exactly `https://DOMAIN/mcp` (or that plus the issuer). Fix the Pocket ID API.           |
| `wrong_issuer`   | Token issuer is not `https://DOMAIN`. Check `APP_URL`/`DOMAIN`.                                          |
| `bad_scope`      | Token lacks `knowledge:read`. Grant it on the app's client.                                              |
| `bad_lifetime`   | Token lifetime is zero, negative or over one hour.                                                       |
| `expired`        | Token expired. The client should refresh; sign in again.                                                 |
| `bad_signature`  | Signed with a key not in Pocket ID's JWKS (or wrong algorithm).                                          |
| `malformed`      | Not a valid access token (wrong `typ`, missing claims, too long). Check the client sent an access token. |

The server also warns at startup if `OWNER_SUBJECT` is still the placeholder.
