# tutti-mcp

[![ci](https://github.com/LukasMerzOrg/tutti-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/LukasMerzOrg/tutti-mcp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

tutti-mcp is a self-hosted [Model Context Protocol](https://modelcontextprotocol.io) server that lets Claude (claude.ai web and mobile, Claude Desktop, Claude Code) create listings on [tutti.ch](https://www.tutti.ch) under your account. It is built on [tutti-api](https://github.com/LukasMerzOrg/tutti-api).

Nothing goes live by accident:

1. **Draft.** Claude saves the listing as a draft. tutti-mcp asks tutti to validate it (`/item/validate`), but publishes nothing.
2. **Preview.** Every draft has an unlisted preview page that renders it like a listing: photos, price, category, condition, description, and tutti's validation result. You can add or remove photos there from your phone.
3. **Confirm.** Only after you tell Claude to publish does it call `publish_listing_draft` with the `confirm_token` from the draft it showed you. The token is bound to the exact content. If the draft or its photos changed since, publishing fails and Claude has to show you the new version.

   Or publish straight from the preview page: once tutti has validated the draft, it shows a **Jetzt auf tutti.ch veröffentlichen** button. The first time on a device it asks for the admin password (the link alone is not enough), then remembers the device for 30 days with a signed, HttpOnly, SameSite=Strict cookie. Changing `TUTTI_MCP_ADMIN_PASSWORD` signs every device out; "Gerät abmelden" signs out one. The button publishes exactly the version on screen: if the draft changed after the page loaded, nothing goes live.

It runs as one container behind your reverse proxy and is its own OAuth 2.1 authorization server, so it plugs into claude.ai as a custom connector. Your tutti session token stays on your server.

> Not affiliated with tutti.ch. tutti-api uses tutti's private app API; respect tutti's terms of service.

## Tools

| Tool                    | Access                   | Purpose                                                                                              |
| ----------------------- | ------------------------ | ---------------------------------------------------------------------------------------------------- |
| `get_listing_form`      | read-only                | The category tree, or the fields of one category: required category fields and allowed option values |
| `research_price`        | read-only                | Search live tutti listings for comparable items: listings plus min/p25/median/p75/max asking prices  |
| `create_listing_draft`  | draft                    | Save and validate a draft; returns `preview_url`, validation, and a `confirm_token` when valid       |
| `update_listing_draft`  | draft                    | Change fields, add/remove/reorder photos; returns a fresh preview and token                          |
| `get_listing_draft`     | read-only                | Re-validate and issue a fresh `confirm_token` (e.g. after photo changes on the preview page)         |
| `list_listing_drafts`   | read-only                | Recent drafts and published listings                                                                 |
| `delete_listing_draft`  | draft, destructive       | Delete a draft and its photos (does not touch live listings)                                         |
| `publish_listing_draft` | **publish**, destructive | Re-validate, upload the photos to tutti, save. Goes live immediately                                 |

Photos can be passed as HTTPS URLs (public hosts only) or base64 data, or uploaded on the preview page. JPEG, PNG and WebP, up to 5 per listing and 10 MB each by default. They stay on your server until publishing.

Errors are structured: `{ "error": "not_found|invalid_input|invalid_state|token_mismatch|validation_failed|not_configured|unauthorized|rejected|backend_unavailable", "message", "hint"? }`.

## Security design

| Concern                  | Design                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Authorization**        | OAuth 2.1 with PKCE (S256) and dynamic client registration (the MCP SDK's auth router). Redirect URIs are allowlisted: claude.ai, claude.com and loopback, plus `TUTTI_MCP_REDIRECT_HOSTS`. Tokens are bound to the `/mcp` resource. Scopes `listings.draft` and `listings.publish`; untick publishing on the consent page and the publish tool is hidden. |
| **Tokens**               | Opaque. Access tokens last 1 hour, refresh tokens 30 days and rotate on every use; reusing an old refresh token revokes the whole family. Only SHA-256 hashes are stored.                                                                                                                                                                                  |
| **Publish confirmation** | `confirm_token` = HMAC over draft id + content hash (all fields and photo hashes) + expiry (30 minutes). Publishing claims the draft atomically, so a draft is published at most once. tutti validates again right before saving.                                                                                                                          |
| **Preview pages**        | `/p/<random 192-bit key>`, `noindex`, `no-referrer`, strict CSP without scripts. Anyone with the link can see the draft and change its photos, which in turn voids any confirmation.                                                                                                                                                                       |
| **Abuse limits**         | 60 requests per minute per token on `/mcp`, 30 per minute per IP on the OAuth endpoints, 10 failed admin-password attempts per 15 minutes per IP.                                                                                                                                                                                                          |
| **DNS rebinding**        | `Origin` on `/mcp` must be the public URL, claude.ai, claude.com or `TUTTI_MCP_ALLOWED_ORIGINS`.                                                                                                                                                                                                                                                           |
| **SSRF**                 | Image URLs must be HTTPS on a public address (checked again on every redirect), with size and time limits.                                                                                                                                                                                                                                                 |
| **Data minimisation**    | Listing text is never logged. tutti's response bodies never reach tool output. Publishes are recorded in an audit table (90 days).                                                                                                                                                                                                                         |

## Quick start

claude.ai connects from Anthropic's cloud, so tutti-mcp needs a **public HTTPS URL**.

### 1. A tutti session token

tutti authenticates with a session token (`X-Tutti-Auth`, valid about a year). Get one with tutti-api:

```sh
git clone https://github.com/LukasMerzOrg/tutti-api && cd tutti-api && npm install
TUTTI_USER=you@example.com TUTTI_PASS=… npm run demo:login   # you type the captcha; demo:session solves it with GEMINI_API_KEY
jq -r .auth.token .tutti-sessions/default.json
```

Set it as `TUTTI_TOKEN`, or copy `.tutti-sessions/default.json` to `<data>/tutti-session.json` (this also keeps the device hash of that login).

### 2. Run it

- **Unraid**: template and SWAG conf in [deploy/unraid/](deploy/unraid/); walkthrough in [docs/unraid.md](docs/unraid.md).
- **Docker Compose with Caddy**: [deploy/docker-compose.yml](deploy/docker-compose.yml).

The image is published on GHCR as `ghcr.io/lukasmerzorg/tutti-mcp` when a `v*` tag is pushed. To build it yourself: `docker build -t tutti-mcp .`

### 3. Connect Claude

- **claude.ai**: Settings → Connectors → Add custom connector → `https://tutti.example.com/mcp`. Leave the OAuth fields empty. On the consent page, enter the admin password and choose whether Claude may publish.
- **Claude Code**: `claude mcp add --transport http tutti https://tutti.example.com/mcp` (or add `--header "Authorization: Bearer $TUTTI_MCP_STATIC_TOKEN"`).

Then try: _"Verkauf mein EXIT-Spiel 'Die Akademie der Zauberkünste' auf tutti, neu, 10 Franken, Versand möglich."_

## Configuration

Every secret also accepts a `_FILE` variant.

| Variable                        | Default                     | Meaning                                                                                                     |
| ------------------------------- | --------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `TUTTI_MCP_PUBLIC_URL`          | — (required)                | Public HTTPS origin, e.g. `https://tutti.example.com`. OAuth issuer; the MCP endpoint is `<url>/mcp`.       |
| `TUTTI_MCP_ADMIN_PASSWORD`      | —                           | Password on the OAuth consent page. Without it nobody can connect via OAuth.                                |
| `TUTTI_TOKEN`                   | —                           | tutti session token. Without it drafts work but can't be validated or published.                            |
| `TUTTI_SESSION_FILE`            | `<data>/tutti-session.json` | tutti-api session snapshot, used if present (`TUTTI_TOKEN` wins for the token).                             |
| `TUTTI_MCP_DEFAULT_POSTAL_CODE` | —                           | Postal code when Claude doesn't pass one.                                                                   |
| `TUTTI_MCP_DATA_DIR`            | `/data`                     | SQLite database and draft photos.                                                                           |
| `TUTTI_MCP_STATIC_TOKEN`        | —                           | Fixed bearer token with full scope, for Claude Code and scripts. `tutti-mcp gen-token` prints a random one. |
| `TUTTI_MCP_MAX_IMAGES`          | `5`                         | Photos per listing.                                                                                         |
| `TUTTI_MCP_MAX_IMAGE_MB`        | `10`                        | Size limit per photo.                                                                                       |
| `TUTTI_MCP_REDIRECT_HOSTS`      | —                           | Extra allowed OAuth redirect hosts (HTTPS).                                                                 |
| `TUTTI_MCP_ALLOWED_ORIGINS`     | —                           | Extra allowed `Origin` values on `/mcp`.                                                                    |
| `TUTTI_MCP_RATE_LIMIT`          | `60`                        | Requests per minute per token on `/mcp`.                                                                    |
| `PORT`                          | `8080`                      | Listen port.                                                                                                |
| `TUTTI_MCP_DEV`                 | off                         | `1` allows an `http://localhost` public URL. Local testing only.                                            |

`GET /healthz` checks the process; `GET /readyz` checks the database and the tutti token (cached 60 s, 503 when degraded).

## Development

```sh
npm install
npm run dev          # http://localhost:8080, data in ./data
npm test             # OAuth flow, all tools, preview page, publish safety (fake tutti backend)
npm run check        # Biome
```

The code: `src/oauth/` (provider + consent page), `src/drafts/` (draft store, validation, confirm tokens, publish), `src/web/preview.ts` (preview page), `src/mcp/tools.ts` (tools), `src/research/price.ts` (price parsing and stats), `src/tutti/gateway.ts` (the only place that talks to tutti).

tutti-api is pinned to a commit of [LukasMerzOrg/tutti-api](https://github.com/LukasMerzOrg/tutti-api) that adds listing creation; once that is on `main` or npm, point `package.json` there.

## License

[MIT](LICENSE)
