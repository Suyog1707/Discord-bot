-- Prisma sends this file as one transaction: all or nothing. No BEGIN of its own,
-- because that hides the reason of a failure.
--
-- Every lock is taken before anything changes. Code from before this release
-- writes songs before their playlist, newer code the other way round, so no
-- order is safe with both. Each try therefore gives up before Postgres looks for
-- a deadlock (after 1 s), lets go of what it holds, and starts again. EXCLUSIVE
-- also stops SELECT ... FOR UPDATE on playlists; plain reads of them go on.
DO $$
BEGIN
  FOR attempt IN 1..40 LOOP
    BEGIN
      SET LOCAL lock_timeout = '500ms';
      LOCK TABLE "sessions" IN ACCESS EXCLUSIVE MODE;
      LOCK TABLE "playlists" IN EXCLUSIVE MODE;
      LOCK TABLE "playlist_tracks" IN ACCESS EXCLUSIVE MODE;
      RETURN;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 40 THEN RAISE; END IF;
    END;
    PERFORM pg_sleep(0.2);
  END LOOP;
END $$;

-- Already held. Should this file ever be sent in parts, this line refuses to run
-- outside a transaction, before anything has changed.
LOCK TABLE "sessions" IN ACCESS EXCLUSIVE MODE;

-- Which songs a Spotify sync put in a playlist. A sync may remove those again;
-- songs people added themselves always stay.
ALTER TABLE "playlist_tracks" ADD COLUMN "fromSpotify" BOOLEAN NOT NULL DEFAULT false;

-- Until now a sync stored its songs without audio data (`encoded` empty), as a
-- Spotify track with a `spotify:track:` identifier and a web link or nothing as
-- `uri`. A song added by hand by name only has no such identifier, or has the
-- same text as its `uri`, so it is never taken for one.
UPDATE "playlist_tracks" AS track
SET "fromSpotify" = true
FROM "playlists" AS playlist
WHERE playlist."id" = track."playlistId"
  AND playlist."spotifyId" IS NOT NULL
  AND track."source" = 'SPOTIFY'
  AND track."encoded" = ''
  AND track."identifier" ~ '^spotify:track:[0-9A-Za-z]+$'
  AND track."uri" IS DISTINCT FROM track."identifier";

-- Songs removed by hand before this release come back on the next sync only if
-- that sync compares the songs, so forget which version was seen last.
UPDATE "playlists" SET "spotifySnapshotId" = NULL WHERE "spotifySnapshotId" IS NOT NULL;

-- Rough place of a sign-in. Sessions from before this stay unknown.
ALTER TABLE "sessions" ADD COLUMN "location" TEXT;
