# Running tutti-mcp on Unraid

tutti-mcp is one container with one data folder, so Unraid's Docker manager is enough. You need a public HTTPS hostname that reaches the container, because claude.ai connects from Anthropic's cloud and the preview links should open on your phone.

The examples use `tutti.example.com`. Replace it with your own host name.

## 1. Image

The template pulls `ghcr.io/lukasmerzorg/tutti-mcp:latest`. CI publishes it when a `v*` tag is pushed. GHCR packages start out private: make it public (GitHub → Packages → tutti-mcp → Package settings → Change visibility) or log in once from the Unraid terminal:

```sh
docker login ghcr.io -u <github-user>   # password: a PAT with read:packages
```

## 2. tutti session token

See [README → A tutti session token](../README.md#1-a-tutti-session-token). Either keep the token for the template, or copy the session file:

```sh
cp .tutti-sessions/default.json /mnt/user/appdata/tutti-mcp/tutti-session.json
chown 99:100 /mnt/user/appdata/tutti-mcp/tutti-session.json
```

The token lasts about a year. When `/readyz` reports `"tutti": "unauthorized"`, get a new one.

## 3. Add the container

1. Create the data folder:

   ```sh
   mkdir -p /mnt/user/appdata/tutti-mcp && chown 99:100 /mnt/user/appdata/tutti-mcp
   ```
1. Copy [deploy/unraid/tutti-mcp.xml](../deploy/unraid/tutti-mcp.xml) to `/boot/config/plugins/dockerMan/templates-user/my-tutti-mcp.xml`.
1. **Docker → Add Container**, pick **tutti-mcp** under _Template_, and fill in:
   - **Public URL**: `https://tutti.example.com`, no trailing slash.
   - **Admin password**: a long password; you enter it once when connecting Claude.
   - **tutti session token**: from step 2 (leave empty if you copied the session file).
   - **Default postal code**: where your items usually are.
   - **WebUI port**: `9091` by default, so it doesn't clash with Termin on 8080/9090.
1. **Apply**. The log should show `"msg":"listening"` with `"tutti":"configured"`.

The template runs the container as `--user 99:100` so it can write to appdata.

## 4. Public HTTPS with SWAG

Same as for Termin:

1. Copy [deploy/unraid/tutti-mcp.subdomain.conf](../deploy/unraid/tutti-mcp.subdomain.conf) to `/mnt/user/appdata/swag/nginx/proxy-confs/`.
2. On the default `bridge` network, set `$upstream_app` to your Unraid LAN IP and `$upstream_port` to `9091`. On a shared custom network, keep `tutti-mcp` / `8080`.
3. Make sure the certificate covers `tutti.example.com` (`SUBDOMAINS`, wildcard or `EXTRA_DOMAINS`) and DNS points there.
4. `docker restart swag && docker exec swag nginx -t`.

No Authelia/Authentik in front: claude.ai must reach `/mcp`, `/authorize` and `/.well-known/*`. The conf allows 80 MB request bodies for photos.

Check from outside your network:

```sh
curl https://tutti.example.com/.well-known/oauth-protected-resource/mcp
curl https://tutti.example.com/readyz
```

## 5. Connect claude.ai

Settings → Connectors → Add custom connector: name `tutti`, URL `https://tutti.example.com/mcp`. On the consent page enter the admin password; untick _Publish_ if Claude should only prepare drafts.

## Updating and backups

- **Update**: Docker tab → _Check for updates_ → _Apply update_. State lives in `/data`.
- **Backup**: `/mnt/user/appdata/tutti-mcp` (database and draft photos).

## Troubleshooting

| Symptom                                                 | Cause                                                                          |
| ------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Container exits with `unable to open database file`     | appdata folder belongs to root. `chown -R 99:100 /mnt/user/appdata/tutti-mcp`. |
| `TUTTI_MCP_PUBLIC_URL must be https`                    | Use the public HTTPS URL, not the LAN address.                                 |
| Drafts say _Nicht von tutti geprüft_ / `not_configured` | No `TUTTI_TOKEN` and no `tutti-session.json`.                                  |
| `unauthorized` from tutti                               | Session token expired; get a fresh one.                                        |
| Photo upload fails with 413                             | Raise `client_max_body_size` in the SWAG conf.                                 |
| 401 loop in claude.ai                                   | Public URL doesn't match the connector URL exactly.                            |
