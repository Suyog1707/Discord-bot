-- Repair the Spotify sync data after old code has written to a migrated database.
--
-- When: containers built before migration
-- 20261227180000_spotify_sync_and_session_location ran after it was applied (a
-- slow or rolled-back deploy). Stop every web-backend and bot container first,
-- run this, then start the new ones.
--
--   psql "$DIRECT_URL" -v ON_ERROR_STOP=1 -f scripts/repair-spotify-sync.sql
--
-- docs/DEPLOYMENT.md has the command for the server.
--
-- Why it is needed: an old sync rewrites a playlist's songs with "fromSpotify"
-- false, which a new sync would keep for ever as songs added by hand, and saves
-- the new snapshot id, so a new sync would not look again.
--
-- Why it is safe: the filter is the migration's, which no song added by hand
-- matches, and a cleared snapshot only makes the next sync compare the songs.
-- It is one transaction, and running it again does no harm.
--
-- It does not bring back songs an old sync deleted. Those still on Spotify
-- return on the next sync; songs added by hand that were deleted do not.
BEGIN;
SET LOCAL lock_timeout = '10s';

-- The app's order: a playlist before its songs.
LOCK TABLE "playlists" IN EXCLUSIVE MODE;
LOCK TABLE "playlist_tracks" IN EXCLUSIVE MODE;

WITH changed AS (
  UPDATE "playlist_tracks" AS track
  SET "fromSpotify" = true
  FROM "playlists" AS playlist
  WHERE playlist."id" = track."playlistId"
    AND playlist."spotifyId" IS NOT NULL
    AND NOT track."fromSpotify"
    AND track."source" = 'SPOTIFY'
    AND track."encoded" = ''
    AND track."identifier" ~ '^spotify:track:[0-9A-Za-z]+$'
    AND track."uri" IS DISTINCT FROM track."identifier"
  RETURNING 1
)
SELECT count(*)::int AS songs_marked_from_spotify FROM changed;

WITH changed AS (
  UPDATE "playlists" SET "spotifySnapshotId" = NULL
  WHERE "spotifySnapshotId" IS NOT NULL
  RETURNING 1
)
SELECT count(*)::int AS snapshots_cleared FROM changed;

COMMIT;
