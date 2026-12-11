# Environment Variables

See .env.example for all required variables.

## Track resolution

| Variable                  | Default              | Purpose                                                                                                                                                                                                                   |
| ------------------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PLAYBACK_PROVIDER_ORDER` | `youtube,soundcloud` | Provider priority. A `soundcloud` entry is ignored unless `SOUNDCLOUD_ENABLED=true`.                                                                                                                                      |
| `SOUNDCLOUD_ENABLED`      | `false`              | Allow the bot to search SoundCloud. Off because every `scsearch:` lookup failed in production with "Did not detect any supported formats". Direct SoundCloud links still go to Lavalink. See PLAYBACK_TROUBLESHOOTING.md. |

## Player scaling

| Variable              | Default                               | Purpose                                                                                                                                       |
| --------------------- | ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `SCALER_ENABLED`      | `false`                               | Start and stop the managed players on demand, keeping one free player ready per server. Off means every player runs all the time.             |
| `SCALER_MANAGED_BOTS` | `player-4,player-5,player-6,player-7` | Players that may be stopped. Only `player-N` labels are accepted; everything else always runs.                                                |
| `SCALER_IDLE_STOP_MS` | `300000`                              | How long a player that has just left voice stays up before it may stop. A spare that never played stops as soon as it is not needed.          |
| `DOCKER_GID`          | (none)                                | Group id owning `/var/run/docker.sock` on the host (`stat -c %g /var/run/docker.sock`), so the scaler container can reach Docker as non-root. |
