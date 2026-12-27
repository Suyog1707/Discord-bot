-- Prisma sends this file as one transaction: all or nothing. No BEGIN of its own,
-- because that hides the reason of a failure. Should it ever be sent in parts,
-- LOCK TABLE refuses to run and nothing is changed.
SET LOCAL lock_timeout = '10s';

-- The app may be running. Every lock is taken now, in the order the app takes
-- them, or the two can deadlock: deleting a user reaches their sessions before
-- their playlists, and a playlist is locked before its songs. EXCLUSIVE also
-- stops SELECT ... FOR UPDATE on playlists, while plain reads of them go on.
LOCK TABLE "sessions" IN ACCESS EXCLUSIVE MODE;
LOCK TABLE "playlists" IN EXCLUSIVE MODE;
LOCK TABLE "playlist_tracks" IN ACCESS EXCLUSIVE MODE;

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
