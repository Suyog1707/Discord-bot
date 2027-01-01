# Deployment

The website runs on Vercel and the data stays on our server:

| Request                                                                | Answered by                 |
| ---------------------------------------------------------------------- | --------------------------- |
| Every page, image, script and server action                            | Vercel                      |
| `/api/*` (sign-in, player, live updates, slash commands) and `/invite` | `web-backend` on the server |

Pages read and change data with `data('name')` from `apps/web/src/lib/data`.
On Vercel that calls the server's private `/api/data/*` endpoint through the
Funnel; on the server it runs the service directly. A page must never import a
service, the database or Redis, because Vercel has none of them.

**What to deploy after a change**

- Design, text or page layout: push to `main`. Vercel publishes it; the server
  needs nothing.
- Anything under `apps/web/src/app/api` or `apps/web/src/lib/services`, a new
  operation in `apps/web/src/lib/data/operations.ts`, or any change in
  `apps/bot`, `packages/` or the database: release the server **first**, then
  let Vercel publish the pages that use it. Follow
  [Releasing the server](#releasing-the-server).

Never rebuild `web-backend` alone when `packages/` or the database changed. The
website backend and the bots share that code and write the same tables, so all
of them have to change together.

If the server is unreachable, the home and sign-in pages still open and the
dashboard shows its error page.

## Releasing the server

The VPS is a company server. Every command here names only this project's
containers (`dmp-*` and `discord-music-*`). Never run a `prune` of any kind,
and never change `cpu_shares`: every service stays at 890.

Do not use `pnpm docker:build`, `docker:up` or `docker:update` for a release:
they delete the old images, and the rollback below needs those.

### 1. Bring the code to the server, before pushing

Pushing `main` to GitHub makes Vercel publish at once, so the push comes last.
Until then the code travels as a file. On the PC, with everything merged into
`main`:

```bash
git bundle create /tmp/tesseract-release.bundle main
scp /tmp/tesseract-release.bundle root@<vps>:/root/
```

On the server, for this and all later steps:

```bash
cd /root/Discord-bot
git status --short   # must list no changed files
git fetch /root/tesseract-release.bundle main
git merge --ff-only FETCH_HEAD

dc() { docker compose --env-file .env -f docker/docker-compose.yml "$@"; }
release=$(date +%Y%m%d-%H%M)   # note it down: the rollback needs it
bots="bot-main bot-player-2 bot-player-3 bot-player-4 bot-player-5"
```

Leave out of `bots` any player that `COMPOSE_PROFILES` in `.env` does not turn
on, and leave out `scaler` everywhere below if that profile is off. `dc config --services`
lists what is on.

### 2. Back up the database

```bash
mkdir -p -m 700 /root/tesseract-backups
backup() (
  umask 077   # only in here: other files must stay readable for the containers
  dc exec -T postgres sh -c 'exec pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
    --format=custom --no-owner --no-acl' > "/root/tesseract-backups/$1.dump" &&
    dc exec -T postgres pg_restore --list < "/root/tesseract-backups/$1.dump" > /dev/null &&
    echo "backup $1 is readable"
)
backup "$release-before"
```

Go on only when it says the backup is readable. This dump holds the tables as
well as the data, so it can be restored in place; the dump of
`scripts/backup-postgres.sh` holds only data.

### 3. Keep the old images and build the new ones

The bots keep playing during this step. The image each container really runs is
the one to keep; `:latest` can already be a newer one after an attempt that was
given up.

```bash
container_of() {   # the service's own container, not one left by "dc run"
  docker ps -aq --filter label=com.docker.compose.project=discord-music \
    --filter "label=com.docker.compose.service=$1" \
    --filter label=com.docker.compose.oneoff=False
}
for service in web-backend scaler $bots; do
  docker tag "$(docker inspect -f '{{.Image}}' "$(container_of "$service")")" \
    "discord-music-$service:before-$release"
done
docker images --filter "reference=discord-music-*:before-$release"
```

Go on only when there was no error and the list has seven lines, one for each
service. Building moves `:latest`, so an image without a `before-` tag can be
lost for a rollback.

```bash
dc build web-backend postgres-migrate scaler $bots
```

### 4. Stop everything that writes

Music stops here. The scaler goes first, or it could start a player again in
the middle of the release.

```bash
dc stop scaler
dc stop web-backend $bots
dc ps --status running --services   # no web-backend, bot or scaler may be left
backup "$release-stopped"
```

PostgreSQL, Redis, Lavalink, the gateway and the Funnel keep running. The
website shows its error page until step 6.

### 5. Migrate

```bash
dc run --rm --no-deps postgres-migrate
```

It must end with "All migrations have been successfully applied" or "No pending
migrations to apply".

**If it fails**, nothing was changed, but Prisma refuses every later migration
until the failed one is cleared. "Lock timeout" means something still used the
tables for about half a minute: a container that was not stopped, or a backup
that was still running. This lists what is connected:

```bash
dc exec -T postgres sh -c 'exec psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "
  SELECT pid, client_addr, state, xact_start, left(query, 80) AS query
  FROM pg_stat_activity
  WHERE datname = current_database() AND pid <> pg_backend_pid()
  ORDER BY xact_start"'
```

Stop what holds them, clear the failed migration, and run it again:

```bash
dc run --rm --no-deps postgres-migrate pnpm --filter @discord-music/database \
  exec prisma migrate resolve --rolled-back 20261227180000_spotify_sync_and_session_location
dc run --rm --no-deps postgres-migrate
```

To give up instead, clear the failed migration with the first of those two
commands, then start the old containers, which still exist:

```bash
for service in web-backend scaler $bots; do
  docker tag "discord-music-$service:before-$release" "discord-music-$service:latest"
done
dc start web-backend $bots
dc start scaler
```

**After a rollback only:** if old containers have run since the database was
migrated, run the [repair](#repairing-playlists-after-a-rollback) now, while
everything is still stopped.

### 6. Start everything together

```bash
dc up -d --no-build
dc ps
docker logs --tail=100 dmp-bot-main
```

`web-backend` and every bot must become healthy. The scaler stops players that
nobody needs within a minute. The CPU share must still be 890 everywhere:

```bash
docker inspect -f '{{.Name}} {{.HostConfig.CpuShares}}' $(dc ps -q)
```

### 7. Register the slash commands

Needed when a command's name, description or options changed. This version
changed the description of `/dislike`.

```bash
dc exec bot-main node dist/scripts/deploy-commands.js
```

### 8. Publish the front end

Check that `/api/health` on the website answers 200, then on the PC:

```bash
git push origin main
```

Vercel builds and publishes it. The old front end keeps working against the
new server until then, because operations were only added.

## Rolling the server back

1. **Vercel first.** Project -> Deployments -> the previous production
   deployment -> Instant Rollback. The new pages need operations the old server
   does not have.
   Vercel then stops publishing pushes by itself, so the next release needs
   "Promote to Production" on its deployment after the push.
2. **Then the server**, in the shell of the release (or set `dc`, `bots` and
   `release` again as in step 1):

   ```bash
   dc stop scaler
   dc stop web-backend $bots
   for service in web-backend scaler $bots; do
     docker tag "discord-music-$service:before-$release" "discord-music-$service:latest"
   done
   dc up -d --no-build
   ```

3. If the description of a command changed, register the old ones with step 7.

Leave the database migrated. The old code works on it, because the migration
only adds columns, and `postgres-migrate` finds nothing to do.

While the old code runs, **do not import or re-sync Spotify playlists**, on the
website or with `/spotify`: the old sync deletes the songs people added
themselves.

Restore the dump only when the data itself is damaged. It throws away
everything written since the dump. Stop `scaler`, `web-backend` and the bots
first, then:

```bash
dc exec -T postgres sh -c 'exec pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
  --clean --if-exists --single-transaction --exit-on-error --no-owner --no-acl' \
  < "/root/tesseract-backups/$release-stopped.dump"
```

### Repairing playlists after a rollback

Old code does not mark the songs it copies from Spotify, so the new code would
take them for songs people added and never remove them. After **every** rollback
that is followed by a new release, run the repair between the steps "Migrate"
and "Start everything together":

```bash
dc exec -T postgres sh -c 'exec psql -v ON_ERROR_STOP=1 \
  -U "$POSTGRES_USER" -d "$POSTGRES_DB"' < scripts/repair-spotify-sync.sql
```

Run it only with `web-backend` and all bots stopped. Running it twice does no
harm. It cannot bring back songs that the old sync deleted.

## Domain-free PC-to-Vercel proxy (staged, opt-in)

The PC's Docker gateway listens only at `127.0.0.1:20900`. Requests without
its `X-Origin-Secret` header return 403; raw Next.js, PostgreSQL, and Redis
have no public ports. Tailscale Funnel provides the HTTPS hostname without
router port forwarding. Funnel itself is public, so the gateway secret is
required even while Tailscale is running.

1. Check the local gateway: `pnpm docker:up`, then
   `curl -i http://127.0.0.1:20900/api/health` must return 403. The protected
   health check must report both database and Redis up.
   During migration, stop the primary bot with
   `docker compose --env-file .env -f docker/docker-compose.yml stop bot-main`
   until the Vercel proxy is live. `pnpm docker:up` starts it again, so repeat
   the stop if you rerun that command before cutover. This prevents Discord
   activity writing to local PostgreSQL while Vercel still uses the old one.
2. On the **PC host**, start and sign in to Tailscale if needed. Enable HTTPS
   and Funnel in the tailnet admin console, then run
   `sudo tailscale funnel --bg 20900`. Run `tailscale funnel status` and copy
   the HTTPS `*.ts.net` URL. Do not forward port 20900 on your router.
3. In Vercel → Project → Settings → Environment Variables, set Production
   `BACKEND_PROXY_URL` to that HTTPS URL, `ORIGIN_SECRET` to the same private
   value in the PC's ignored `.env`, and `BACKEND_PROXY_ENABLED=true`. Do not
   add `WEB_BACKEND_LOCAL` to Vercel or prefix the secret with `NEXT_PUBLIC_`.
   Redeploy Production: environment changes do not modify existing deployments.
4. With that flag on Vercel, the middleware forwards `/api/*` and `/invite` to
   the web backend and Vercel renders everything else. Missing URL or secret
   returns 503 on every path. Test the
   public Vercel website, OAuth, `/api/health`, and Discord interactions.
   A direct visit to the Funnel hostname without the secret must return 403.
   Keep `NEXTAUTH_URL`, `NEXT_PUBLIC_APP_URL`, Discord's Interactions Endpoint
   URL, and OAuth callback on the public Vercel domain.
   Only after that verification, start the primary bot with
   `docker compose --env-file .env -f docker/docker-compose.yml start bot-main`.
5. Once the proxy is verified, remove live `DATABASE_URL`, `DIRECT_URL`,
   `REDIS_URL`, and bot/OAuth secrets from Vercel and redeploy. The Vercel build
   must remain a workspace build; Prisma client generation does not require a
   working database. The PC's backend retains the runtime secrets.

If Vercel's proxy flag or secret is missing, requests fail with 503 instead of
falling back to Supabase or Upstash. To roll back to the PC from the VPS, stop
VPS bots and writes, point `BACKEND_PROXY_URL` at the PC Funnel URL, and
redeploy; do not disable the proxy flag.

## Checklist

1. **Secrets** — set all variables from `.env.example`. Verify with
   `pnpm run check:env:prod` (Redis + Lavalink are mandatory in production).
2. **Database** — `pnpm docker:up` starts local PostgreSQL and runs committed
   Prisma migrations before the web backend or bots start. For host-side CLI
   commands, `DATABASE_URL` and `DIRECT_URL` both point to the loopback Docker
   port. Keep the private database dump until the VPS restore is verified.
3. **Web (Vercel)** — root directory `apps/web`. The build command lives in
   `apps/web/vercel.json` and must stay a workspace build, not a bare
   `next build`: the app imports `@discord-music/shared` and
   `@discord-music/database` through their `exports`, which point at `dist/`,
   and Vercel never builds a workspace dependency on its own. A plain
   `next build` therefore fails at webpack resolution — "Module not found" for
   both packages. Routing it through Turborepo builds them first
   (`--filter=@discord-music/web...`, where the trailing `...` means "and its
   dependencies"), which is also what runs `prisma generate`, so the client
   cannot go stale behind Vercel's dependency cache.
   The Vercel runtime should hold only the Funnel proxy URL and origin secret,
   plus public build-time values. Do not put live database, Redis, bot, or OAuth
   credentials there after the proxy is active.
   Add the production callback URL in the Discord developer portal:
   `https://<domain>/api/auth/callback/discord`.

   The Docker web backend hosts the **command router** — Discord posts every
   slash command to `POST /api/discord/interactions` via the public Vercel URL.
   The backend, not Vercel, needs:

   - `BOT_PUBLIC_KEY` — the command application's public key. Without it the
     route refuses to serve at all (503), because an endpoint that cannot check
     signatures is one anybody can drive.
   - `BOT_TOKEN` — used to ask Discord which voice channel the caller is in.

   Turn on **Fluid compute** for the project. Autocomplete is the one path with
   no deferral to hide behind — it must answer inside three seconds — and cold
   starts are what threaten it.

4. **Lavalink (PC, then VPS)** — use a strong `LAVALINK_PASSWORD`; host port 20003
   binds to loopback only and must not be forwarded. Deploy
   the `yt-cipher` sidecar alongside it (it is in `docker/docker-compose.yml`)
   and leave it unpublished — Lavalink reaches it as `http://yt-cipher:8001` to
   decipher YouTube stream signatures. Without it, YouTube playback fails with
   `Must find sig function from script`. Keep the `youtube-plugin` version in
   `application.yml` current: the startup log prints a notice when a newer
   release exists, and YouTube regularly breaks older ones.
5. **Bots (PC, then VPS)** — Compose builds and runs the primary bot and any
   configured player profiles with Docker-internal PostgreSQL and Redis URLs.
   Register slash commands once, and again whenever one changes:
   `pnpm --filter @discord-music/bot run commands:deploy`, or on the server as
   in [step 7](#7-register-the-slash-commands) (unset `BOT_DEV_GUILD_ID` for
   global registration).
6. **Monitoring** — check `/api/health` through Vercel (503 = required
   dependency down); ship pino JSON logs from the bot host. Never publish the
   origin secret in a public uptime-check configuration.

7. **Recommendations (optional)** — `GROQ_API_KEY` enables natural-language
   `/ask` parsing (without it a keyword parser handles it), and
   `LASTFM_API_KEY` enables the similarity graph that autoplay's _discovery_
   slots and `/ask` draw candidates from (without it autoplay still plays the
   listener's own library, playlists and history, just with no discoveries).
   MusicBrainz needs no key and supplies canonical artist identity plus the tags
   that drive language matching; `MUSICBRAINZ_ENABLED=false` is a kill switch
   for its one-request-per-second limit. None of these are required to play
   music — each degrades on its own.

## Notes

- Web and bots share the private Docker PostgreSQL and Redis services so live
  control and queue views line up. `DIRECT_URL` is for migration CLI commands.
- The bot refuses to boot in production if any dependency is unreachable —
  fix the dependency rather than downgrading NODE_ENV.

## How commands reach the fleet

Discord delivers an application's interactions either down its gateway
connection or to an HTTPS endpoint — never both, and setting the endpoint moves
_all_ of them: commands, buttons and menus alike. Both modes route to the whole
fleet, over the same Redis queues, with the same decision (`routeInteraction`).

### Recommended: gateway (Interactions Endpoint URL cleared)

**Leave the Interactions Endpoint URL empty** (developer portal → the command
application → General Information). Main receives commands over its own
gateway within milliseconds, acknowledges them locally, picks the bot for the
caller's voice channel and pushes the command onto that bot's queue — its own
included — where each bot's interaction subscriber runs it. Multi-room routing
is kept. The player applications keep their gateways and are untouched.

Why this is the recommended mode: through Vercel and a Tailscale Funnel,
commands reached the VPS 2.8–40 s after Discord created them (Funnel's TLS
relay alone took 1.2–6 s). Discord's window is 3 s, so people saw "application
did not respond" and `10015 Unknown Webhook`, while the bots themselves took
about 50 ms. The gateway path removes the relay entirely.

Requirements and limits:

- Main needs Redis. Without Redis, or when a command's raw payload was not
  captured, main runs the command locally — single-room, as before routing
  existed.
- Main must be up for commands to work. That is the same blast radius as
  before an endpoint was ever set.

### Alternative: HTTP router (Interactions Endpoint URL set)

Still supported; the web router is unchanged. Do it once, on the command
application only.

1. Confirm the router answers. Discord validates the URL by sending a PING and
   a handful of deliberately-invalid signatures; it will refuse the URL unless
   the bad ones come back 401.
2. Developer portal → the command application → General Information →
   **Interactions Endpoint URL** → `https://<domain>/api/discord/interactions`
   → Save.
3. Check a command in each server. Player containers should start logging
   commands they have never seen before (`"routed": true`).
4. Check a controller button, and `/spotify playlists` if Spotify tokens are
   configured — those are the two paths that change shape, not just address.

Use this only if the relay path is fast enough for your deployment; if commands
start timing out, go back to the gateway.

### Rolling back

**Clear the Interactions Endpoint URL.** Commands resume over the gateway
within seconds, with no deploy and no restart, and now keep multi-room routing:
main routes them to the fleet exactly as the web router does. Rehearse it once
so it is a known move rather than a thing to work out under pressure.

The same switch works the other way: setting the URL moves everything back to
the web router. Nothing disconnects either way.

The failure the HTTP mode adds is real and worth naming: with the endpoint set,
an outage of the web deployment takes down every slash command in every server.
In gateway mode the same is true of the primary bot container instead. Pick the
one whose outage you would rather have, and keep the switch in mind as the lever.

## Player scaling (start players on demand)

With `SCALER_ENABLED=true`, only `main`, `player-2` and `player-3` run all the
time. `player-4` and `player-5` are started when they are about to be needed and
stopped again afterwards:

- Every server always has exactly one free player ready, so `/play` never waits
  for a container to boot. A player busy in one server is still free in
  another, so this is worked out per server.
- When that free player takes a room, the next one is started straight away.
- A spare that was never used stops as soon as another player is free. A
  player that has just left voice stays up for `SCALER_IDLE_STOP_MS` (5
  minutes), then stops if another player is free.
- If two `/play`s use up the spare within seconds, the second waits (up to
  30 s) for the next player to boot instead of being refused.

How it works: the primary bot decides (it already allocates every room) and
writes the players that should run to Redis. The `dmp-scaler` container
carries that out through the Docker socket, one start and one stop per tick at
most. If the primary stops writing, the order expires and the scaler does
nothing. The scaler never stops a player that holds or is promised a room.

**The scaler mounts `/var/run/docker.sock`, which is root-equivalent on the
host.** Its code refuses every container that is not `dmp-bot-player-N` and
listed in `SCALER_MANAGED_BOTS`, and only inspects, starts and stops. It gets
no `.env` file, publishes no port, and runs as the unprivileged `node` user.

Turning it on, on the VPS:

1. `stat -c %g /var/run/docker.sock`, and put the number in `.env` as
   `DOCKER_GID=`.
2. In `.env`: `SCALER_ENABLED=true`, and add `scaler` to `COMPOSE_PROFILES`
   (e.g. `players,funnel,scaler`).
3. `pnpm run docker:build && pnpm run docker:up`. All players start as usual;
   within a minute the scaler stops the ones nobody needs (after a restart of
   main, idle players get the full grace period first).
4. Watch it: `docker logs -f --tail=100 dmp-scaler`, and `Player scaling
changed` lines in `docker logs --tail=200 dmp-bot-main`.

Turning it off: set `SCALER_ENABLED=false` and run `pnpm run docker:up` (or
`docker start` the stopped players). Every player then runs all the time again.

## Own Tailscale Funnel for the website (replaces the host Funnel)

The data path is browser -> Vercel (middleware rewrite or page data call to
`BACKEND_PROXY_URL`) -> Tailscale Funnel -> `web-gateway`. The Funnel on the
VPS host's tailscaled belongs to the company tailnet and is congested: TLS
handshakes take 12-31 s or fail, so Vercel returns 502
`ROUTER_EXTERNAL_TARGET_HANDSHAKE_ERROR`. Instead, the `tailscale-funnel`
service runs a separate Tailscale node in a container, joined to a personal
tailnet, in userspace mode (no host network changes, no contact with the host's
tailscaled). It serves its own Funnel straight to `web-gateway:8080` over the
compose network.

1. In the **personal** Tailscale admin console (login.tailscale.com):
   - DNS: enable MagicDNS and HTTPS Certificates.
   - Access controls: make sure the policy grants the `funnel` node attribute,
     e.g. `"nodeAttrs": [{"target": ["autogroup:member"], "attr": ["funnel"]}]`
     (the default policy usually has it).
   - Settings -> Keys: generate an auth key (not reusable, not ephemeral).
2. On the VPS, in `/root/Discord-bot/.env`, set `TS_AUTHKEY=...` and
   `COMPOSE_PROFILES=players,funnel`.
3. Start it, then read the URL:

   ```bash
   docker compose --env-file .env -f docker/docker-compose.yml up -d tailscale-funnel
   docker logs dmp-tailscale
   docker exec dmp-tailscale tailscale funnel status
   ```

4. Test from anywhere (403 is correct without the secret; it should be fast):

   ```bash
   curl -s -o /dev/null -w '%{http_code} %{time_appconnect}\n' https://tesseract-web.<tailnet>.ts.net/api/health
   ```

5. In Vercel, set `BACKEND_PROXY_URL` to that URL and Redeploy.
6. Leave the company host's own Funnel config alone; it is not ours to change.

The security model is unchanged: the gateway still requires `X-Origin-Secret`,
and only Vercel knows it. The auth key is only needed for the first login; the
node state lives in the `tailscale-state` volume.

`serve.json` also serves port 8443 for another project, CineVerse, whose router
(`cineverse-router`) is on the same Docker network. Keep that entry: without it,
CineVerse loses its database connection when this container restarts.
