# Playback quality

Set `PLAYBACK_PROVIDER_ORDER=youtube,soundcloud` in the VPS's private `.env`.
Existing explicit settings override the new default. Recreate bot containers
after changing environment variables; a restart alone does not replace them.

The resolver prefers lyrics/audio recordings, matches artist and duration,
rejects cutscenes and opening/ending sequences, and rejects unrequested
sped-up/slowed variants. Explicit media URLs deliberately preserve the selected
upload. Matching cannot inspect the audio or guarantee every upload is clean.

Lavalink buffers 10 seconds of decoded audio (`frameBufferDurationMs`) and uses
a 400 ms NAS send buffer. Quality is at maximum (Opus 10, resampling HIGH).
These settings mitigate short stalls; they cannot fix persistent upstream throttling, packet loss or an overloaded VPS.

If speed is wrong, check `/filter` and turn off nightcore/vaporwave/speed effects.
If a recording is quiet, first check the Discord user's local bot volume and
the bot's `/volume` setting. No automatic loudness normalization is implemented:
raising every recording's gain would clip already-loud songs.

For persistent pauses capture `docker stats --no-stream` and recent Lavalink
and affected player logs during playback, plus the selected song URL. Do not
include OAuth tokens or `.env` contents. Live listening and multiple concurrent
players on the VPS are required to confirm playback stability.

## Audio sounds dull or low quality

**Cause (found in production, 2026-12-22).** Signed in as TV, YouTube offers one
format only: itag 18, the ~96 kbps AAC track of a 360p video. Lavalink decodes
it and encodes it again for Discord. itag 251 (Opus) and 140 are withheld.

**Fix.** The ANDROID_VR client still gets itag 251, but needs its own sign-in:
without one, YouTube refuses this VPS or serves only the first 1 MB. On the VPS,
with the stack running, `pnpm run youtube:login`, and approve the code with a
burner Google account. It takes effect at once. Until then, or if VR is refused,
playback falls back to TV in the old quality.

Opus reaches Discord untouched only at 100% volume with no `/filter`. Anything
else makes Lavalink re-encode it, which costs quality and CPU.

**Check which format is served** (`audio/webm` is Opus, `video/mp4` is itag 18):

```bash
docker exec dmp-lavalink sh -c 'curl -s -m 10 -D - -o /dev/null --max-filesize 1 \
  -H "Authorization: $LAVALINK_SERVER_PASSWORD" \
  http://127.0.0.1:2333/youtube/stream/7wtfhZwyrcc' | grep -i content-type
```

**Lavalink does not start: "Invalid status code for oauth2 token fetch: 400".**
A saved refresh token was revoked. `pnpm run youtube:login --clear` (add `--tv`
for the TV token), `pnpm run docker:up`, then sign in again.

## SoundCloud lookups fail: "Did not detect any supported formats"

**Symptom.** Lavalink logs `FriendlyException: Something went wrong while
looking up the track. Caused by: java.lang.RuntimeException: Did not detect any
supported formats` for every `scsearch:` query, the bot's resolver logs
`fromSoundcloud: 0` on every resolution, and each Spotify playlist track pays
roughly 1.8-2.2 s for the doomed SoundCloud search.

**Cause.** Lavalink's SoundCloud source cannot find a supported stream format
for current SoundCloud tracks, so searches never yield a playable result.

**Fix.** `SOUNDCLOUD_ENABLED` defaults to `false`: the bot never sends a
`scsearch:` query and never waits on one, and YouTube resolution is unchanged.
Only set it to `true` after confirming `scsearch` works again (for example after
a Lavalink/lavaplayer update). `/play source:SoundCloud` with a text query is
refused with a message while it is off.

Direct SoundCloud links are still handed to Lavalink unchanged; if one fails
while SoundCloud is disabled, the user gets a clear message suggesting a YouTube
or Spotify link instead.

## Playback freezes, then plays fast to catch up

**Symptom.** Audio stalls for 1-2 s, then runs at roughly double speed until it
has caught up.

**Reading the log.** Lavalink reports frame counters about once a minute per
session, and the bot logs them under the `audio-health` module. A minute with
lost frames logs `Lavalink audio frames dropped` at `warn`; healthy minutes log
at `debug`. Ideal is 3000 `sent` frames per playing player per minute.

- `deficit > 0`: frames were neither sent nor nulled, so Lavalink's 20 ms audio
  sender fell behind (host CPU steal or a long GC pause). This is the freeze
  and burst. Check `lossPct`, `lavalinkLoad` and `systemLoad`.
- `nulled > 0`: the source had no audio ready, so the track's stream stalled.

**Cause and fix.** Sustained deficits alongside a high `st` column in `vmstat 1`
mean the VPS's shared CPU is being taken by the hypervisor; the real fix is
dedicated vCPUs. The compose file runs Lavalink with ZGC to remove GC pauses as
a contributing cause.

**Synchronized healthchecks (found in production).** Steal bursts of 25-52%
landed every minute at about second :02, lining up with listener reports and
mid-song frame drops. `vmstat 1` (the `st` column) showed the burst, and
`ps -eo pcpu,args --sort=-pcpu` sampled during it showed the top CPU users were
the Docker healthchecks: a `node -e fetch(...)` per container (about 150% CPU
on bots, 112% on web-backend). Eight containers had restarted together, so
their 30 s checks fired in sync, and the burst got the VPS throttled, starving
Lavalink's 20 ms sender. Fix: the bot and web-backend healthchecks now use
busybox `wget` (already in node:22-alpine) every 60 s.

**Shared-host load (2026-12-22).** Over 12-20 December the sender missed 92 s of
audio in total. The worst minutes were about :01 and :31 past the hour, up to
3.7 s each, while CPU steal averaged 9% and the host's CPU pressure was above
70%. Lavalink itself used under 2% CPU and spent almost no time waiting for
memory (4 s in 11 days, against 54 minutes waiting for CPU), so more RAM does
not help. All our containers deliberately run at `cpu_shares: 890`, about 10%
below the default, because the company's containers on this host come first. The remedies are less load on the host
or running the bot on a VPS with dedicated vCPUs.

`nulled` frames in a minute where a song changed are the load gap between two
songs, not a stutter: 97% of them were that.

**Buffer and quality settings.** `bufferDurationMs` is the native send queue of
already-encoded audio. At 1000 ms it made pause lag by about 1 s and enlarged
the catch-up bursts; it is now 400. It has no effect on sound quality. Quality
settings are at maximum (`opusEncodingQuality: 10`, `resamplingQuality: HIGH`).

**`nulled` frames with low steal.** Mid-song `nulled` frames while CPU steal is
only 1-6% point to YouTube download stalls, not the VPS. To see stalls,
retries, throttling and cipher calls, temporarily set
`dev.lavalink.youtube` and `com.sedmelluq.discord.lavaplayer.tools.io` to
`DEBUG` under `logging.level` in `docker/lavalink/application.yml`. That
logging was removed because `dev.lavalink.youtube: DEBUG` prints part of the
OAuth refresh token at startup. Never commit it, and never share those logs.
