-- Which songs a Spotify sync put in a playlist. A sync may remove those again;
-- songs people added themselves always stay.
ALTER TABLE "playlist_tracks" ADD COLUMN "fromSpotify" BOOLEAN NOT NULL DEFAULT false;

-- Until now a sync stored its songs without audio data (`encoded` empty), while
-- a song added by hand always carried it. That tells the existing rows apart.
UPDATE "playlist_tracks" AS track
SET "fromSpotify" = true
FROM "playlists" AS playlist
WHERE playlist."id" = track."playlistId"
  AND playlist."spotifyId" IS NOT NULL
  AND track."identifier" LIKE 'spotify:track:%'
  AND track."encoded" = '';

-- Songs removed by hand before this release come back on the next sync only if
-- that sync compares the songs, so forget which version was seen last.
UPDATE "playlists" SET "spotifySnapshotId" = NULL WHERE "spotifySnapshotId" IS NOT NULL;

-- Rough place of a sign-in. Sessions from before this stay unknown.
ALTER TABLE "sessions" ADD COLUMN "location" TEXT;
