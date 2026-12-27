# API

All endpoints live under `/api`, require a session cookie (Discord OAuth via
`/api/auth/*`), and return one envelope:

```json
{ "success": true,  "data": { } }
{ "success": false, "error": { "code": "NOT_FOUND", "message": "…" } }
```

Errors carry stable codes (`VALIDATION_FAILED`, `UNAUTHENTICATED`, `FORBIDDEN`,
`NOT_FOUND`, `CONFLICT`, `RATE_LIMITED`, `UPSTREAM_UNAVAILABLE`, `INTERNAL`).
Every route is rate-limited per user; 429 responses include `Retry-After`.

## Endpoints

| Method           | Path                                | Description                                                                                          |
| ---------------- | ----------------------------------- | ---------------------------------------------------------------------------------------------------- |
| GET              | `/api/user`                         | Profile and playlist count                                                                           |
| GET              | `/api/server`                       | Manageable servers with bot presence, `plays30d` and `lastViewed`                                    |
| GET              | `/api/server/:guildId`              | Settings, named DJs and saved rooms: each room's current track, up to 100 after it, and `trackCount` |
| PATCH            | `/api/server/:guildId/settings`     | Update only the settings sent; `defaultVolume` is 0 to 100, unknown fields are refused               |
| GET              | `/api/server/:guildId/roles`        | Roles as `{id, name, color}`, for the DJ role picker                                                 |
| GET              | `/api/server/:guildId/members`      | People whose name starts with `?q=` (1 to 32 characters), at most 10, as `{id, name, avatar}`        |
| GET              | `/api/server/:guildId/djs`          | Saved DJs our database cannot name: status `member` (with name, avatar), `left` or `unknown`         |
| GET              | `/api/server/:guildId/analytics`    | Listening analytics, `?days=7\|30\|90` (default 30); recent plays list each song once                |
| GET              | `/api/server/:guildId/events`       | Live player state (SSE stream)                                                                       |
| POST             | `/api/player/:guildId`              | Live control: `{action: pause\|resume\|skip\|stop\|shuffle}` or `{action: "volume", volume: 0-200}`  |
| GET              | `/api/music/:guildId/history`       | Recent plays, each song once                                                                         |
| GET/DELETE       | `/api/user/history`                 | Own history, each song once (paged, see below) / clear it                                            |
| DELETE           | `/api/user/history/:historyId`      | Remove that song: every play of it                                                                   |
| GET              | `/api/user/favorites`               | Own favorite tracks (paged, see below)                                                               |
| DELETE           | `/api/user/favorites/:favoriteId`   | Remove one favorite                                                                                  |
| GET/POST         | `/api/user/dislikes`                | List (paged, see below) / add disliked songs                                                         |
| POST             | `/api/user/dislikes/remove`         | Un-reject many tracks at once                                                                        |
| DELETE           | `/api/user/dislikes/:trackKey`      | Un-reject one track (key URL-encoded)                                                                |
| GET/POST         | `/api/playlist`                     | List / create playlists                                                                              |
| GET/PATCH/DELETE | `/api/playlist/:id`                 | Read / rename+visibility / delete                                                                    |
| GET/POST         | `/api/playlist/:id/tracks`          | List the songs (paged, see below) / append a track                                                   |
| DELETE           | `/api/playlist/:id/tracks/:trackId` | Remove a track                                                                                       |
| GET/DELETE       | `/api/settings/sessions`            | List sessions / revoke all others                                                                    |
| DELETE           | `/api/settings/sessions/:id`        | Revoke one session                                                                                   |
| GET              | `/api/health`                       | Liveness + dependency status (no auth)                                                               |

Guild-scoped routes require the caller to have Manage Server on that guild
(verified against Discord) _and_ the bot to be present.

`POST /api/player/*` relays to the bot over Redis pub/sub; without Redis (or a
running bot) it returns `UPSTREAM_UNAVAILABLE`.

`/api/user/dislikes` is the listener's own preference, so it needs no Manage
Server. `POST` takes `{ title, author, isrc?, trackKey?, guildId?, skipIfPlaying? }`
and, when `guildId` is given, also relays a `dislike` command to that guild's
live player; `DELETE` accepts `?guildId=` to relay `undislike`. The relay is
best-effort — the stored row is the dislike, and autoplay honours it on its next
pass whether or not a player was listening.

`GET /api/user/history`, `/api/user/favorites` and `/api/user/dislikes` are paged
the same way and answer `{ items, nextCursor, total }`. `?q=` (up to 200
characters) keeps songs whose title or artist contains every word, ignoring case;
only the first 8 words count. `?sort=` is `newest` (default), `oldest`, `title` or `artist`. `?limit=` is 1..100
(default 50; anything else is refused) and `?cursor=` is the previous page's
`nextCursor`, `null` on the last page; a cursor only works with the sort it was
made under. An empty parameter means an absent one. `total` counts every song
matching `q`. Pages can be up to 45 seconds behind songs played or added from
Discord.

`GET /api/playlist/:id/tracks` answers `{ items, nextCursor, total }`. Each item
is `{ id, title, author, durationMs, uri, artworkUrl, fromSpotify }`. `?q=` keeps
songs whose title or artist contains every word (up to 8), ignoring case.
`?sort=` is `position` (default, the playlist's order), `title`, `artist` or
`newest` (recently added). `?limit=` and `?cursor=` work as for the song lists
above. If the playlist has been synced since, or the last song of a page is gone,
the next page starts over from the first song: drop the ones you already have and
keep following `nextCursor`. Another user's playlist
is `NOT_FOUND`.

Each playlist in `GET /api/playlist` has `sync`: `null` when it is not from
Spotify, else `{ lastSyncedAt, allowed, reason }`. `reason` says why a re-sync is
not allowed. When Spotify has not answered yet, `allowed` is `true`.

Playlists, their songs and the list of Spotify playlists are cached for up to 45
seconds. Changes made on the website show at once; songs changed from Discord can
show up to 45 seconds late.

`POST /api/user/dislikes/remove` takes `{ trackKeys: string[] (1..100),
guildId? }` and answers `{ removed }` — how many of the caller's own rows went
away. Keys that were never theirs, or already gone, count as nothing removed,
so a resubmitted purge is safe. With `guildId`, removals of ten keys or fewer
are relayed to the live player; a larger purge is not, because the planner
re-reads dislikes from the database on its next pass anyway.

A listener may hold at most 500 dislikes (`DISLIKES_MAX_PER_USER`). That cap is
deliberate — an abuse guard in the same spirit as the playlist and favourites
limits. Adds past it fail with a validation error; nothing is silently evicted,
and pagination plus bulk removal is how the list is kept under it.

`GET /api/server/:guildId/events` is a Server-Sent Events stream: every message
is a `data:` line holding one full `PlayerEvent` snapshot, plus a `: ping`
comment every 25s to keep intermediaries from closing an idle connection. On
connect the route subscribes first, then replays the snapshot the bot retains in
Redis (`dmp:player:state:<guildId>`, 6h TTL, deleted on disconnect), so a tab
opened mid-song — or reconnecting — shows the real state immediately instead of
waiting for the next event. Because every event is a complete snapshot, a
duplicate delivered in that window is harmless; nothing is sent when no state is
retained and the page keeps its server-rendered fallback.
