# Security

Rate limiting, CSRF, XSS protection, validation, authorization.

## The interactions endpoint

`POST /api/discord/interactions` is a public URL with no session behind it. The
only thing separating a genuine slash command from a forgery is an Ed25519
signature over the exact request body, checked before anything looks at the
payload (`apps/web/src/lib/discord/verify-signature.ts`).

Three rules that are easy to break and expensive to break:

- **The raw body is read first.** A request body is a one-shot stream, and the
  signature covers the bytes Discord sent — parsing and re-serialising produces
  different bytes and every signature fails.
- **A bad signature is a 401, not a 400.** Discord probes the endpoint with
  deliberately-invalid signatures when the URL is saved and refuses the URL
  unless they are rejected with 401.
- **No key, no service.** With `BOT_PUBLIC_KEY` unset the route answers 503
  rather than serving unverified requests.

## Secrets on Vercel

The dashboard holds `DATABASE_URL`, `REDIS_URL` and — since the command router
moved there — `BOT_TOKEN`.

The bot token is used for exactly four calls, all of them reads:

| Call                                     | Why                                                                                       | File                                           |
| ---------------------------------------- | ----------------------------------------------------------------------------------------- | ---------------------------------------------- |
| `GET /guilds/{id}/voice-states/{user}`   | Which voice channel is the caller standing in? The interaction payload does not carry it. | `apps/web/src/lib/interactions/discord-api.ts` |
| `GET /guilds/{id}/roles`                 | The DJ role picker on the server page shows names instead of ids.                         | `apps/web/src/lib/discord/guild-lookup.ts`     |
| `GET /guilds/{id}/members/search?query=` | The DJ member picker finds people by name.                                                | `apps/web/src/lib/discord/guild-lookup.ts`     |
| `GET /guilds/{id}/members/{user}`        | Names a saved DJ our own database cannot name.                                            | `apps/web/src/lib/discord/guild-lookup.ts`     |

The three server lookups follow these rules:

- **Manage Server first.** `requireManagedGuild` runs before the cache, the
  database or Discord is asked, so nobody can use the bot to look into a server
  they do not manage. Without the permission the answer is 403.
- **Server-side only.** The browser calls `/api/server/:guildId/roles`,
  `/api/server/:guildId/members?q=` and `/api/server/:guildId/djs`; the token
  never leaves the server and is never part of an error message.
- **Little data.** A role is its id, name and colour. A member is an id, a name
  and an avatar address; everything else Discord sends is dropped.
- **Bounded.** A search is 1 to 32 characters and returns at most 10 people.
  Roles are cached for 60 seconds and searches for 30. Members by id are looked
  up only for the saved DJs (at most 50, three at a time) and cached for 5
  minutes, including those who are not in the server. After a 429 no further
  call is made until the time Discord gave has passed, and after a 401 or 403
  none for a minute.

A saved DJ is named from our own database only when that person has played
something in that server. Naming every id would let a manager type any id and
learn whether that person uses this service. Everyone else is looked up in
Discord. A manager can therefore save an id to learn whether that person is in
their own server, and their name and avatar there, but nothing about other
servers. If Discord cannot answer, the page shows the id.

This is a genuine widening of what a compromise of the web deployment would
reach: that token can control the bot, not merely read the database. It is
recorded here rather than left implicit. `BOT_TOKEN` is in the logger's
redaction list (`packages/shared/src/logger/index.ts`), as are `token`,
`secret` and the `authorization` header, so it cannot reach a log line by
accident.

## Who may manage a server

Every route, page and server action about one server goes through
`requireManagedGuild` (`apps/web/src/lib/authz.ts`): the signed-in user must own
the server or have Administrator or Manage Server there, and the bot must be in
it. The user always comes from the session, never from the request. Discord's
server list is kept for at most 5 minutes, so a permission taken away in Discord
stops working here within that time. A live stream that is already open repeats
the session and permission check every minute, so it closes within a minute of a
sign-out and within about 6 minutes of losing the permission. If Discord or the
database cannot answer, it stays open and asks again a minute later.

Disliking a song is the one exception: `/api/user/dislikes`, `/api/user/dislikes/remove`
and `/api/user/dislikes/:trackKey` may name a server without that permission. It
is the listener's own preference, it returns nothing about the server, and the
bot changes the live queue only when the person is part of that listening
session.
