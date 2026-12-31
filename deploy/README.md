# Mounted-library Docker deployment

The [long2know/retroassembly fork](https://github.com/long2know/retroassembly) publishes
**`ghcr.io/long2know/retroassembly:latest`**. Omitting the tag also selects `latest`.
Use the [ready-to-copy compose.yaml](compose.yaml); no local source build, archive import,
DockerHub credentials, or task-specific tooling is required. Builds run on GitHub-hosted
Ubuntu runners. The published platform is **linux/amd64**.

The sample uses `pull_policy: always`, the `retroassembly` service/container name,
`restart: unless-stopped`, UID/GID `1000:1000`, host port `8910` → container port `8000`,
and `${DOCKER_DATA}/retroassembly/data` → writable `/app/data`.

Before deploying, back up your existing app data and ensure it is writable by the selected UID/GID.
The ROM and BIOS directories must already exist and be readable by that user. Nothing automatically
creates these bind sources, changes their ownership, or mounts existing native saves/storage.
Do not run a second instance against a live app-data directory.

```sh
# Save deploy/compose.yaml in your deployment directory as compose.yaml.
curl --fail --location --output compose.yaml \
  https://raw.githubusercontent.com/long2know/retroassembly/main/deploy/compose.yaml
export DOCKER_DATA=/your/application-data-parent
# For a new installation only; do not alter an existing collection or app-data ownership blindly.
mkdir -p "$DOCKER_DATA/retroassembly/data"
docker compose --env-file /dev/null -f compose.yaml config --quiet
docker compose --env-file /dev/null -f compose.yaml pull
docker compose --env-file /dev/null -f compose.yaml up -d --no-build
```

The long bind syntax enforces `read_only: true` for `/app/roms` and `/app/bios`, and
`create_host_path: false` for all three binds. Docker therefore rejects writes to ROM/BIOS
even if application code attempts them. `/app/data` remains writable for SQLite, metadata,
artwork, and new saves/states. PUID/PGID alone do not repair filesystem permissions;
the Compose `user` setting selects the process UID/GID.

## Runtime configuration

These are all variables exposed by the sample Compose. Override them with exported
variables before `docker compose` runs. `--env-file /dev/null` avoids accidentally loading
a live `.env`; credentials and personal configuration must never be committed.

| Variable                                             | Default                                               |
| ---------------------------------------------------- | ----------------------------------------------------- |
| `DOCKER_DATA`                                        | Required; your application-data parent                |
| `RETROASSEMBLY_IMAGE`                                | `ghcr.io/long2know/retroassembly:latest`              |
| `BASE_URL`                                           | `/`; optional runtime application path prefix         |
| `PUID`, `PGID`                                       | `1000`, `1000`                                        |
| `RETROASSEMBLY_HTTP_BIND`                            | Unset; Docker's default (normally all interfaces)     |
| `RETROASSEMBLY_HTTP_PORT`                            | `8910`                                                |
| `RETROASSEMBLY_ROM_SOURCE`                           | `/mnt/emu/Emulation/roms`                             |
| `RETROASSEMBLY_BIOS_SOURCE`                          | `/mnt/emu/Emulation/bios`                             |
| `RETROASSEMBLY_RUN_TIME_AUTH_MODE`                   | `default`; [forward auth](#authentik-forward-auth)    |
| `RETROASSEMBLY_RUN_TIME_AUTHENTIK_PROXY_SECRET`      | Unset; required for `authentik`, `external`, `split`  |
| `RETROASSEMBLY_RUN_TIME_AUTHENTIK_REQUIRED_GROUP`    | Unset; no additional group check                      |
| `RETROASSEMBLY_RUN_TIME_AUTHENTIK_ADMIN_UID`         | Unset; no Authentik mounted administrator             |
| `RETROASSEMBLY_RUN_TIME_AUTHENTIK_LOGOUT_URL`        | Unset; defaults to `/outpost.goauthentik.io/sign_out` |
| `RETROASSEMBLY_RUN_TIME_LOCAL_PROXY_SECRET`          | Unset; optional private listener for `split` only     |
| `RETROASSEMBLY_RUN_TIME_ENABLE_SHARED_ROM_LIBRARY`   | `true`                                                |
| `RETROASSEMBLY_RUN_TIME_SHARED_LIBRARY_ONLY`         | `true`                                                |
| `RETROASSEMBLY_RUN_TIME_SHARED_ROM_DIRECTORY`        | `/app/roms`                                           |
| `RETROASSEMBLY_RUN_TIME_SHARED_BIOS_DIRECTORY`       | `/app/bios`                                           |
| `RETROASSEMBLY_RUN_TIME_SHARED_ROM_SCAN_INTERVAL`    | Initial default: `300` seconds; `0` means manual-only |
| `RETROASSEMBLY_RUN_TIME_SHARED_ROM_METADATA_ENABLED` | `true`; `false` is a hard provider-network disable    |
| `RETROASSEMBLY_RUN_TIME_DATA_DIRECTORY`              | `/app/data`                                           |
| `RETROASSEMBLY_RUN_TIME_STORAGE_DIRECTORY`           | `/app/data/storage`                                   |

Keep the internal directory overrides aligned with their mounts. Explicit source roots
must not overlap writable data/storage; invalid configurations fail closed.
Provider enrichment is best-effort and requires connectivity. Browser emulator cores are
downloaded from upstream's pinned CDN URLs; this image is not a fully offline emulator bundle.

### Optional ES-DE sources

Keep the existing `/app/data`, `/app/roms` and `/app/bios` binds and their
environment variables unchanged. Keep your current image, user, authentication,
port and `BASE_URL` (for example `8911:8000` and `/retroassembly`). Neither
optional source requires the other.

For example, an existing deployment can use both sources with **four binds**
and **no new container environment variables**:

| Linux host example                        | Container        | Access                        |
| ----------------------------------------- | ---------------- | ----------------------------- |
| `${DOCKER_DATA}/games/retroassembly/data` | `/app/data`      | Existing writable app data    |
| `/media/emu/Emulation/roms`               | `/app/roms`      | Existing read-only ROMs       |
| `/media/emu/Emulation/bios`               | `/app/bios`      | Existing read-only BIOS       |
| `/media/emu/Emulation`                    | `/app/emulation` | Add read-only for ES-DE media |

The example uses a custom app-data location. Keep your current host path;
the base sample uses `${DOCKER_DATA}/retroassembly/data`.

#### Add Emulation for media

Append **one item** to the existing `retroassembly` service's `volumes` list:

```yaml
- type: bind
  source: /media/emu/Emulation
  target: /app/emulation
  read_only: true
  bind:
    create_host_path: false
```

Use the existing path on the **Docker host**, e.g. `/media/emu/Emulation` or
`/mnt/emu/Emulation`. No new container environment variable is required.
Alternatively, save [compose.esde-media.yaml](compose.esde-media.yaml) beside
`compose.yaml` and use this override **instead of** editing the volumes list:

```sh
export RETROASSEMBLY_EMULATION_SOURCE=/media/emu/Emulation
docker compose --env-file /dev/null -f compose.yaml -f compose.esde-media.yaml config --quiet
docker compose --env-file /dev/null -f compose.yaml -f compose.esde-media.yaml up -d --no-build
```

With mounted libraries enabled, Node checks only
`/app/emulation/storage/downloaded_media` at startup. If missing or unsafe, it
skips local media without affecting the ROM library. The parent bind makes other
files visible to the container, but the app does not scan or serve sibling saves,
tools, gamelists or other files through it. ROMs and BIOS still come from
`/app/roms` and `/app/bios`. If you already mount a media directory elsewhere,
an explicit `RETROASSEMBLY_RUN_TIME_ESDE_MEDIA_DIRECTORY` in the service takes
precedence and must point to a valid, separate, absolute `downloaded_media` root.

#### Use copied gamelists in existing app data

If you already copied the gamelists to `esde-gamelists/` **inside** the app
data folder, leave them there. No fifth bind or gamelists variable is needed.
For the example above, the path
`${DOCKER_DATA}/games/retroassembly/data/esde-gamelists/nes/gamelist.xml`
appears as `/app/data/esde-gamelists/nes/gamelist.xml`. Copy the **contents**
of ES-DE's `gamelists/`, not another enclosing `gamelists/` folder.

The application reads this direct child only, never creates it, modifies
its files or serves XML. The data bind itself stays writable for SQLite,
temporary catalogs, artwork and saves. Keep `esde-gamelists` separate from
`/app/data/storage` and do not use symlinks. The existing app-data root
must exist; an absent `esde-gamelists` directory is fine.

**Optional separate source:** If the gamelists are outside app data, you can
instead use [compose.esde-gamelists.yaml](compose.esde-gamelists.yaml). It adds
a separate read-only bind and sets
`RETROASSEMBLY_RUN_TIME_ESDE_GAMELISTS_DIRECTORY=/app/esde/gamelists`.
This explicit source takes priority over the copy in app data. Do not set the
variable to a directory inside app data.

```sh
export RETROASSEMBLY_ESDE_GAMELISTS_SOURCE="$DOCKER_DATA/games/retroassembly/esde-gamelists"
docker compose --env-file /dev/null -f compose.yaml -f compose.esde-media.yaml -f compose.esde-gamelists.yaml config --quiet
docker compose --env-file /dev/null -f compose.yaml -f compose.esde-media.yaml -f compose.esde-gamelists.yaml up -d --no-build
```

Omit `-f compose.esde-media.yaml` for gamelists alone or if you added the
Emulation bind directly. Use the same selected `-f` files on subsequent
Compose commands. Recreate the container when changing binds; restart after
adding a previously absent directory. For changes inside an existing source,
choose **Settings → ROM / Metadata → Scan ROM folders**. Local enrichment works
with provider downloads disabled. See [matching and supported media](../docs/mounted-library.md#es-de-gamelists-and-media).

### Hosting under a path prefix

Set `BASE_URL` in the container environment; the **same published image** works at `/`,
`/retroassembly`, or a nested path such as `/games/retroassembly`. No rebuild, build argument,
app-data migration or collection changes are needed. Unset, empty and `/` all retain root
hosting. One trailing slash is normalized away; the bare prefix redirects to its slash form.
Prefixes consist of URL-safe ASCII segments (letters, digits, `_`, `-`, `.`, `~`), not an
origin or URL. Empty segments, `.`/`..`, percent escapes, spaces, queries and fragments are
rejected at startup rather than silently falling back to root.

For example, the sample Compose already passes `${BASE_URL:-/}` through:

```sh
export BASE_URL=/retroassembly
export RETROASSEMBLY_ROM_SOURCE=/media/emu/Emulation/roms
export RETROASSEMBLY_BIOS_SOURCE=/media/emu/Emulation/bios
docker compose --env-file /dev/null -f compose.yaml up -d --no-build
# Open https://arcade.example/retroassembly/
```

Or put `BASE_URL: /retroassembly` directly under the service's `environment`. Keep the
existing UID/GID, port `8910`, read-only source mounts and writable
`${DOCKER_DATA}/retroassembly/data:/app/data`. Restart/recreate the container when changing
the prefix; close old tabs and sign in at the new URL.

The reverse proxy must **preserve the prefix**, including API, file, asset, `.data` and
`__manifest` requests. Do not strip it or use forwarded-prefix headers as configuration.
Example nginx locations for a loopback-published port:

```nginx
location = /retroassembly {
    return 308 /retroassembly/$is_args$args;
}
location /retroassembly/ {
    proxy_pass http://127.0.0.1:8910;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
}
```

There is deliberately **no trailing slash on `proxy_pass`**: nginx must forward
`/retroassembly/library` unchanged. Restrict direct access to the application when trusting
proxy-supplied host/protocol headers. Requests outside the configured prefix return `404`;
configure other locations independently. Use the same rule with the full nested prefix.
For normal login, health/readiness probes must use `<prefix>/login` rather than `/login`.
With [forward auth](#authentik-forward-auth), use the protected configuration below instead
of this location and expect unauthenticated probes to be challenged.

Local accounts keep their existing data. For OIDC, register
`https://arcade.example/retroassembly/login/oidc/callback` with the provider; if
`RETROASSEMBLY_RUN_TIME_OIDC_REDIRECT_URI` is explicitly set, update it to that same public
callback. Supabase OAuth returns to `https://arcade.example/retroassembly/login`; allow that
redirect URL in Supabase (the provider's Supabase callback itself is unchanged). Session and
OAuth-flow cookies are scoped to the application path. External provider/CDN URLs remain
external. This runtime deployment option targets the Node/Docker image; Workers retain
their root-hosted configuration.

## Authentik forward auth

This is opt-in for **Node/Docker**, not Workers. `RETROASSEMBLY_RUN_TIME_AUTH_MODE` selects:

- `default`: unchanged local, OIDC or Supabase selection. The sample uses local accounts.
  Leave all Authentik and local proxy settings empty in this mode.
- `authentik` (alias `external`): require Authentik on every app request, including local
  access. No second RetroAssembly login or fallback to local sessions.
- `split`: the same protection except on a trusted local connection as described below.
  Leave OIDC and Supabase settings out of both forward-auth modes.

The public proxy must supply `X-RetroAssembly-Proxy-Secret` and the outpost's
`X-Authentik-Uid` and `X-Authentik-Username`. Each UID gets a separate passwordless profile
outside local account management. The displayed username may change or match another user;
it never links accounts or transfers saves.
Optionally require one exact, case-sensitive group in `X-Authentik-Groups` (e.g. `players`
in `family|players`). `RETROASSEMBLY_RUN_TIME_AUTHENTIK_ADMIN_UID` grants one exact UID
only the existing privileged mounted actions (listing and restoring hidden games). It
doesn't bypass group checks or make other library actions such as scans admin-only.

### Public origin

Configure an Authentik **Forward auth (single application)** provider for the public HTTPS
origin (here `https://arcade.example`), apply your access policy and assign it to an outpost.
Keep the app and outpost upstreams private. With nginx on the Docker host, bind the app to
loopback as below. For a containerized proxy, remove `ports` entirely and use
`http://retroassembly:8000` on an isolated network. Never expose the backend as a second
public entry point.

Generate each proxy secret once (e.g. `openssl rand -hex 32`): use at least 32 printable
ASCII characters without leading or trailing whitespace. Supply the same value to Compose and the
corresponding private nginx configuration, **not** to the browser or Authentik. Keep secrets
out of source control, shell history, logs and shared config dumps. For example, in Bash,
keeping the usual data and mount exports:

```bash
export RETROASSEMBLY_HTTP_BIND=127.0.0.1
export RETROASSEMBLY_RUN_TIME_AUTH_MODE=authentik
read -rsp 'Authentik proxy secret: ' RETROASSEMBLY_RUN_TIME_AUTHENTIK_PROXY_SECRET
export RETROASSEMBLY_RUN_TIME_AUTHENTIK_PROXY_SECRET
# Optional:
# export RETROASSEMBLY_RUN_TIME_AUTHENTIK_REQUIRED_GROUP=players
# export BASE_URL=/games/retroassembly
```

Use nginx with `auth_request` ([Authentik reference](https://docs.goauthentik.io/add-secure-apps/providers/proxy/server_nginx/)).
Use dedicated HTTPS virtual hosts with one exact `server_name` each and reject unknown hosts.
The shared `/etc/nginx/snippets/retroassembly.conf` and the locations below replace or clear
the identity, secret and forwarding headers the app reads. Strip any additional custom
`X-Authentik-*` headers at ingress. Preserve ordinary React Router request headers and
`X-RetroAssembly-Account` for private NES saves. Omit the trailing slash on `proxy_pass`
to preserve `BASE_URL`.

```nginx
proxy_pass http://127.0.0.1:8910;
proxy_set_header Host $server_name;
proxy_set_header Forwarded "";
proxy_set_header X-Forwarded-Host $server_name;
proxy_set_header X-Forwarded-Proto https;
proxy_set_header X-Forwarded-For $remote_addr;
proxy_set_header X-Real-IP $remote_addr;
proxy_set_header X-Authentik-Name "";
proxy_set_header X-Authentik-Email "";
proxy_set_header X-Authentik-Entitlements "";
proxy_set_header X-Authentik-Jwt "";
```

Inside the public TLS server, protect **every** app path, including APIs, files, assets,
`.data` and `__manifest`. Do not add bypass locations or shared response caching. Only
the outpost handles `/outpost.goauthentik.io/` at the origin root, even with `BASE_URL`.
Replace the example outpost address and secret placeholder in a restricted nginx config.

```nginx
server_name arcade.example;

location ^~ /outpost.goauthentik.io/ {
    proxy_pass http://127.0.0.1:9000;
    proxy_pass_request_headers off;
    proxy_pass_request_body off;
    proxy_set_header Content-Length "";
    proxy_set_header Host $server_name;
    proxy_set_header X-Original-URL https://$server_name$request_uri;
    proxy_set_header X-Forwarded-Proto https;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header Cookie $http_cookie;
    proxy_set_header User-Agent $http_user_agent;
}

location ^~ / {
    auth_request /outpost.goauthentik.io/auth/nginx;
    error_page 401 = @authentik_signin;
    auth_request_set $auth_cookie $upstream_http_set_cookie;
    add_header Set-Cookie $auth_cookie always;
    auth_request_set $auth_uid $upstream_http_x_authentik_uid;
    auth_request_set $auth_username $upstream_http_x_authentik_username;
    auth_request_set $auth_groups $upstream_http_x_authentik_groups;
    proxy_set_header X-Authentik-Uid $auth_uid;
    proxy_set_header X-Authentik-Username $auth_username;
    proxy_set_header X-Authentik-Groups $auth_groups;
    proxy_set_header Authorization "";
    proxy_set_header X-RetroAssembly-Proxy-Secret "<authentik-proxy-secret>";
    include /etc/nginx/snippets/retroassembly.conf;
}

location @authentik_signin {
    internal;
    add_header Set-Cookie $auth_cookie always;
    return 302 https://$server_name/outpost.goauthentik.io/start?rd=https://$server_name$request_uri;
}
```

Logout goes to the outpost's `/outpost.goauthentik.io/sign_out`. To override it, set
`RETROASSEMBLY_RUN_TIME_AUTHENTIK_LOGOUT_URL` to a trusted HTTPS URL or root-relative path.
Do not prepend `BASE_URL` to the outpost path.

### Split: private local login

In `split`, direct local login requires **both** an unforwarded loopback socket peer and a
`localhost` or loopback Host, without identity headers. A LAN address, forwarded client IP
or Host alone is not enough. **Docker NAT is not loopback**, even with a loopback publish.

For Docker, keep the public configuration above and add a separate, firewall- and ACL-limited
HTTPS listener for local accounts. Give it a **different** 32+ character printable ASCII
secret on the same header. Never select this listener by a client header on the public port.
Only this private listener sends the local secret, with **no** Authentik identity headers.
All other requests require Authentik.

```bash
export RETROASSEMBLY_RUN_TIME_AUTH_MODE=split
read -rsp 'Private proxy secret: ' RETROASSEMBLY_RUN_TIME_LOCAL_PROXY_SECRET
export RETROASSEMBLY_RUN_TIME_LOCAL_PROXY_SECRET
```

```nginx
# In a separate TLS server; replace the private address, allowed network and secret.
listen 192.168.50.10:443 ssl;
server_name arcade.internal.example;
location ^~ / {
    allow 192.168.50.0/24;
    deny all;
    proxy_set_header X-Authentik-Uid "";
    proxy_set_header X-Authentik-Username "";
    proxy_set_header X-Authentik-Groups "";
    proxy_set_header X-RetroAssembly-Proxy-Secret "<local-proxy-secret>";
    include /etc/nginx/snippets/retroassembly.conf;
}
```

### Apply, verify and revert

Keep the selected exports in effect for every recreation. Run `nginx -t`, then recreate
the app and reload nginx. `config --quiet` validates Compose without printing secrets.

```sh
docker compose --env-file /dev/null -f compose.yaml config --quiet
docker compose --env-file /dev/null -f compose.yaml up -d --no-build
```

In a fresh browser, open `<prefix>/library` on the public host. Check for an Authentik
challenge, direct return to the library, successful file/API requests, and outpost logout.
Verify a second UID sees separate saves, a missing required group is denied, and only the
configured UID has privileged mounted controls. In `split`, check that the private host
shows local login only from the allowed network and that local login does not grant public
access.

To revert, restrict access first. Set `RETROASSEMBLY_RUN_TIME_AUTH_MODE=default`, unset
the Authentik settings and local proxy secret, restore the original proxy and login settings,
and recreate the container. Verify the original login before reopening access. Do not delete
app data or remap accounts. For an image downgrade, follow [digest rollback](#pull-update-and-rollback).

## ROM indexing and metadata controls

Open **Settings → Library → Enabled Platforms** to see counts from the existing index,
including platforms currently disabled in your preferences. **Enable platforms with ROMs**
explicitly selects platforms with indexed entries; merely opening settings never changes
that selection or scans the source. **Hide empty platforms** changes the view only.

The mounted-only **Settings → ROM / Metadata** tab separates these actions:

- **Scan ROM folders** reconciles filenames, source availability and optional ES-DE data. Unchanged paths retain
  their ROM IDs, private save/history associations, manual metadata and app-owned artwork.
- **Refresh metadata** explicitly retries identification with the existing upstream providers,
  reusing cached content hashes when the source revision has not changed.
- **Retry missing covers** is separate from identification. A missing provider image is not a
  broken ROM; expected HTTP 404 responses are recorded as missing artwork, not success.
- **Automatic metadata and cover downloads** controls background enrichment and browser-side
  remote artwork fallbacks. Turn it off for cached-only browsing; stored/manual artwork still
  renders, and explicit refresh/retry remains available when network policy permits.
- **Scan interval (seconds)** persists in app data; `0` means manual-only scanning. The Compose
  interval is the initial default, not an instruction to erase saved settings on restart.

Settings, source-revision/hash caches, identification outcomes and downloaded artwork live
under writable `/app/data`, never in the read-only collection. Turning automatic downloads
off does not delete cached artwork or reset the database. The environment variable
`RETROASSEMBLY_RUN_TIME_SHARED_ROM_METADATA_ENABLED=false` is a separate hard ceiling:
automatic and explicit provider requests are disabled, regardless of the saved switch.
Emulator core downloads are separate from metadata policy; this is not a fully offline bundle.

Matching uses the existing upstream identification service and content MD5 where it is safe
to identify one supported payload (including a single-ROM ZIP). Filename matching remains a
fallback, not proof of content identity. Ambiguous archives, multi-file sets, hacks and
variants may remain unmatched or have no cover; no universal matching, source conversion,
renaming, or new emulator/core support is promised. See [the detailed behavior and limits](../docs/mounted-library.md).

## Pull, update and rollback

Before updating, stop the app and back up **app-owned data** consistently (including SQLite).
Keep the previous image digest and the matching data backup; schema migrations may prevent
an older image from using newer data. Never modify ROM/BIOS/native-save directories as part
of an application update.

```sh
export DOCKER_DATA=/your/application-data-parent
# Record the running image and its registry digest before updating.
docker inspect retroassembly --format '{{.Config.Image}} {{.Image}}'
docker image inspect "$(docker inspect retroassembly --format '{{.Image}}')" \
  --format '{{json .RepoDigests}}'
docker compose --env-file /dev/null -f compose.yaml stop
# Back up "$DOCKER_DATA/retroassembly/data" here using your existing backup procedure.
docker compose --env-file /dev/null -f compose.yaml pull
docker compose --env-file /dev/null -f compose.yaml up -d --no-build
docker compose --env-file /dev/null -f compose.yaml logs --tail=100 retroassembly
```

Each published commit also has `ghcr.io/long2know/retroassembly:sha-<full-commit>`.
For reproducible deployment or rollback, prefer its immutable `sha256` digest from the
successful Actions summary:

```sh
export RETROASSEMBLY_IMAGE=ghcr.io/long2know/retroassembly@sha256:REPLACE_WITH_VERIFIED_DIGEST
# Stop and restore the corresponding app-data backup first if rolling back a migration.
docker compose --env-file /dev/null -f compose.yaml pull
docker compose --env-file /dev/null -f compose.yaml up -d --no-build
```

Unset `RETROASSEMBLY_IMAGE` to return to the default `latest`. No feature-specific public
image tag is used. Digest pinning does not replace app-data backups.

## GitHub-hosted builds and publication

The repository includes both workflows; there are no hidden local build prerequisites:

- [Verify and publish](../.github/workflows/test.yaml) runs on pushes to `main` or `stlong/**`,
  PRs targeting this fork's `main`, and manual dispatch.
- [Verify public image](../.github/workflows/verify-published.yaml) is a manual, read-only
  anonymous-registry and real-browser recovery check.

The first workflow restores **Node 26.12.1** and **pnpm 12.11.2**, installs the frozen lockfile,
generates the ignored Worker/Router declarations, runs the unit suite, and checks formatting,
lint and types with zero warnings. It builds the production Dockerfile for `linux/amd64`,
including the original MIT license and readable/traversable files for UID 1000.
The Dockerfile also uses frozen installs.

The same built image must pass real mounted-library Docker/browser acceptance both at root
and at `/games/retroassembly`, and the gate must
reject an intentionally writable synthetic ROM bind. Only trusted `main` push/manual runs
can pass that exact accepted image through a checksum-verified Actions artifact to a
`packages: write` publication job. PR code never receives package-write permission.
The SHA-tagged candidate is then pulled by digest onto a fresh runner using
`packages: read`, its image ID and source/revision/MIT OCI labels are checked, and the same
root/subpath browser/read-only/persistence test runs again. Only then is the unchanged manifest promoted
to `latest`. Promotion refuses stale source revisions; commit tags must not be overwritten.

GHCR authentication uses Actions' short-lived `GITHUB_TOKEN` only. No PAT, DockerHub secret,
host daemon changes, or local dependency/browser installation is needed.
Public source does **not** make a newly created GHCR package public automatically. If the
publication report says private, the package owner must open
[package settings](https://github.com/users/long2know/packages/container/retroassembly/settings),
choose **Change visibility → Public**, and confirm. Authenticated runner acceptance and
anonymous access are reported separately. Anonymous manifest and pull success—not the source
repository's visibility—prove public availability.

### Build from source without building on the deployment computer

To develop, clone the native fork and use `stlong/` feature branches:

```sh
git clone https://github.com/long2know/retroassembly.git
cd retroassembly
git remote add upstream https://github.com/arianrhodsandlot/retroassembly.git
git switch -c stlong/your-change
# Edit source, stage specific intended files, and commit.
git push --set-upstream origin stlong/your-change
```

That push runs source checks and the Docker/browser gate on GitHub, without publishing.
Review and merge into **this fork's** `main` to publish a new image. To trigger the workflow
manually, use the Actions tab's **Verify and publish → Run workflow**, or:

```sh
gh workflow run test.yaml --repo long2know/retroassembly --ref main
gh run list --repo long2know/retroassembly --workflow test.yaml --limit 5
gh run watch RUN_ID --repo long2know/retroassembly --exit-status
```

Publication of a SHA tag is one-time. For a transient failure after the candidate was pushed,
rerun only the failed downstream jobs; do not rerun an already-published commit's entire
build to replace its tag. Use a new reviewed source commit for a new build.
Actions run summaries record the commit tag and registry digest; acceptance JSON artifacts
retain the actual image identity, mount flags, write failures, browser results and source
snapshots for 30 days. The source and GHCR digest remain the durable recovery references;
the temporary image-transfer artifact is retained for three days.

After making the package public, or to validate an existing rollback image anonymously:

```sh
gh workflow run verify-published.yaml --repo long2know/retroassembly --ref main \
  -f digest=sha256:REPLACE_WITH_VERIFIED_DIGEST \
  -f revision=REPLACE_WITH_FULL_SOURCE_COMMIT
gh run list --repo long2know/retroassembly --workflow verify-published.yaml --limit 5
gh run watch RUN_ID --repo long2know/retroassembly --exit-status
```

This workflow requests no package token, verifies anonymous SHA-tag/digest manifests, pulls
with an empty Docker credential configuration, checks source labels, and exercises the
pulled image with the real browser fixture. It never uses the real deployment mounts.

### Merge upstream safely

Keep `origin` pointing at `long2know/retroassembly` and `upstream` pointing at
`arianrhodsandlot/retroassembly`. Preserve the native fork relationship and merge history:

```sh
git fetch origin
git fetch upstream
git switch -c stlong/upstream-merge origin/main
git merge --no-ff upstream/main
# Resolve conflicts, retaining this fork's mounted-library code, migration,
# GHCR workflows, deployment contracts, tests, and upstream license notices.
git push --set-upstream origin stlong/upstream-merge
gh pr create --repo long2know/retroassembly --base main --head stlong/upstream-merge \
  --title "Merge upstream updates" --body "Preserve mounted-library support and verify hosted gates."
```

Review the changes and require the hosted checks before merging into the fork's `main`.
Do not use forced sync, reset, force-push, or a fresh unrelated history to make the fork
match upstream; those can erase the preserved application changes. Never target the
upstream repository with the fork's maintenance PR.

## Supported sources and limitations

The top-level ROM folders identify platforms, including implemented ES-DE aliases
such as `famicom` → `nes`, `megadrive` → `genesis`, and `ps1` → `psx`.
Games can be nested beneath those folders. Mounted PlayStation supports standalone CHD,
compatible unencrypted single-disc PBP with compressed blocks (including standard
zero-padded indexes), and bounded M3U playlists containing only CHDs.
CUE/BIN and other multi-file disc dependencies are not resolved. See the
[mounted library format limits](../docs/mounted-library.md#bios-and-browser-format-boundaries).
The app does not convert, move, rename, delete, or repair source files. Symlinks and source
escapes are rejected.

BIOS discovery uses upstream expected filenames, and expected MD5 checksums where supplied.
Discovery does not prove that arbitrary bytes are valid firmware. Existing native saves,
save states, and mixed emulator storage are deliberately not imported or mounted by default.
Game/core/controller/browser compatibility is not universal.

## Source checks used by hosted CI

The GitHub runner uses Node 26.12.1 and the pnpm version pinned in `package.json`.
The existing esbuild dependency
bundles unit tests before native `node --test`, because upstream's metadata SDK exports
TypeScript-only dependency files that Node cannot strip inside `node_modules`.

```sh
pnpm install --frozen-lockfile
node --input-type=module -e "import {prepareWranglerConfig} from './scripts/utils.ts'; await prepareWranglerConfig({force:true})"
WRANGLER_SEND_METRICS=false pnpm exec wrangler types src/types/worker-configuration.d.ts
pnpm exec react-router typegen
pnpm test:unit
pnpm vp check --fix
```

Generated Worker and Router types are build prerequisites, not hand-written declarations.
CI rejects warnings and formatting changes, then the Dockerfile builds the application.
Its build-time permission normalization never changes host ROM/BIOS mounts.

## Reproducible isolated acceptance

The hosted workflows install Playwright Chromium and invoke the existing test against
the already-built image or the exact registry digest:

```sh
pnpm exec playwright install --with-deps chromium
RETROASSEMBLY_MOUNTED_TEST_BROWSER=chromium \
RETROASSEMBLY_MOUNTED_TEST_IMAGE=ghcr.io/long2know/retroassembly@sha256:REPLACE_WITH_VERIFIED_DIGEST \
node tests/e2e/mounted-library-docker.ts
# Repeat against that exact image/digest, with separate synthetic data:
RETROASSEMBLY_MOUNTED_TEST_BASE_URL=/games/retroassembly \
RETROASSEMBLY_MOUNTED_TEST_BROWSER=chromium \
RETROASSEMBLY_MOUNTED_TEST_IMAGE=ghcr.io/long2know/retroassembly@sha256:REPLACE_WITH_VERIFIED_DIGEST \
RETROASSEMBLY_MOUNTED_TEST_REPORT=node_modules/.cache/ci/subpath-image.json \
node tests/e2e/mounted-library-docker.ts
```

Both runs retain all read-only, real emulator-frame, save/resume and two-restart assertions.
The browser gate also checks login/logout, deep-route reload/hydration, CSS/JS and lazy
imports, route discovery, app-owned files/artwork and forbidden same-origin root requests.
Acceptance JSON records resource URLs and the settings screenshot's public URL; the
prefixed screenshot is `mounted-metadata-settings-subpath.png` alongside the existing root
screenshot in the workflow artifacts.

This focused extension of the existing Playwright suite creates its own original NES
homebrew, synthetic BIOS/palette bytes, and a controlled metadata HTTP fixture. It uses uniquely named containers and a fresh
data volume, UID 1000:1000, real read-only bind mounts, and a dynamic loopback port.
It never uses the deployment container name, port 8910, real collections, or live app data.
It checks bytes, Docker mount flags, `EROFS`, browser WASM/core loading and changing
emulated frames, app-owned metadata/state persistence across two restarts, invalid paths,
and source names/hashes/mtimes/modes. Only its own containers, volume, and generated fixture
directory are removed. A JSON report is written under `node_modules/.cache/` by default;
set `RETROASSEMBLY_MOUNTED_TEST_REPORT` to retain it elsewhere.

The helper defaults to installed Chrome outside CI and to an already-pulled
`ghcr.io/long2know/retroassembly:latest` image. `RETROASSEMBLY_MOUNTED_TEST_BROWSER=chromium`
selects installed Playwright Chromium.
`RETROASSEMBLY_MOUNTED_TEST_IMAGE` selects an already-available image or pulled digest.
For a gate self-test, set `RETROASSEMBLY_MOUNTED_TEST_MUTATION=rw-rom-bind`: this changes
only the generated fixture bind and must fail its Docker `RW: false` assertion.

The tested fixture is original legal NES homebrew with the `fceumm` browser core and
synthetic `nes.pal` bytes, not a claim that arbitrary BIOS bytes are valid firmware.
Real WASM loading, changing frames, saved-state resume, metadata/art/private-state
persistence, two restarts, UID 1000, read-only bind enforcement and unchanged source
names/bytes/modes/mtimes are required. Threaded/cross-origin-isolated cores, every browser
and controller, other platforms, and real provider availability are not established by
this focused gate.
