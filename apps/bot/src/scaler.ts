/**
 * The scaler container: start and stop player containers on the primary's order.
 *
 * The primary decides which players should run (`core/fleet-scaler.ts`) and
 * writes that to Redis. This process reads it, compares it with what Docker
 * reports, and acts — one start and one stop per tick at most. It also reports
 * what Docker says back to Redis, so the primary can tell a booting player
 * from a stopped one.
 *
 * It has no Discord token, no database and no open port: Redis and the Docker
 * socket only. The socket is powerful, so every call goes through
 * `scaler/docker-client.ts`, which refuses any container that is not a managed
 * player (`dmp-bot-player-N`, and only those listed in SCALER_MANAGED_BOTS).
 */
import {
  botClaimKey,
  containerNameFor,
  FLEET_SCALE_STATE_TTL_SECONDS,
  fleetScaleDesiredKey,
  fleetScaleStateKey,
  parseScaleDesired,
  type ContainerStatus,
} from '@discord-music/shared';
import { loadScalerEnv } from '@discord-music/shared/env';
import { createLogger } from '@discord-music/shared/logger';
import {
  closeRedis,
  connectRedis,
  createRedisClient,
  readLiveBots,
  type Redis,
} from '@discord-music/shared/redis';

import {
  ContainerNotOwnedError,
  createDockerClient,
  type DockerClient,
} from './scaler/docker-client.js';
import { reconcile } from './scaler/reconcile.js';

const env = loadScalerEnv();
const logger = createLogger({
  name: 'scaler',
  level: env.LOG_LEVEL,
  pretty: env.NODE_ENV !== 'production',
});

const managed = env.SCALER_MANAGED_BOTS;
const failedStartAt = new Map<string, number>();
let stopping = false;
let timer: NodeJS.Timeout | undefined;

/** Bots holding a room or promised one, straight from Redis. */
async function readBusy(redis: Redis): Promise<ReadonlySet<string>> {
  const [presence, claims] = await Promise.all([
    readLiveBots(redis),
    redis.mget(...managed.map((botId) => botClaimKey(botId))),
  ]);
  const busy = new Set(
    presence.filter((entry) => entry.rooms.length > 0).map((entry) => entry.botId),
  );
  managed.forEach((botId, index) => {
    if (claims[index] != null) busy.add(botId);
  });
  return busy;
}

/**
 * Say a problem once, and again only after it has cleared and come back, so a
 * standing condition does not fill the log every few seconds.
 */
const reported = new Set<string>();
function reportOnce(key: string, report: () => void): void {
  if (reported.has(key)) return;
  reported.add(key);
  report();
}
function cleared(key: string): void {
  reported.delete(key);
}

/**
 * What Docker says about each managed player, checked one by one so that one
 * odd container never holds up the rest.
 *
 * A container with a player's name that our compose project did not create is
 * someone else's: it is reported as `missing` (ours does not exist) and never
 * acted on. A container Docker could not answer for is left out of the map,
 * which means "unknown": nothing is started or stopped on a guess.
 */
async function readStatuses(docker: DockerClient): Promise<Map<string, ContainerStatus>> {
  const statuses = new Map<string, ContainerStatus>();
  for (const botId of managed) {
    const container = containerNameFor(botId);
    try {
      statuses.set(botId, await docker.status(container));
      cleared(`foreign:${botId}`);
      cleared(`unknown:${botId}`);
    } catch (error) {
      if (error instanceof ContainerNotOwnedError) {
        statuses.set(botId, 'missing');
        reportOnce(`foreign:${botId}`, () => {
          logger.error(
            { botId, container },
            'A container with this player name belongs to something else; leaving it alone',
          );
        });
      } else {
        reportOnce(`unknown:${botId}`, () => {
          logger.warn({ err: error, container }, 'Could not read player container state');
        });
      }
    }
  }
  return statuses;
}

async function tick(redis: Redis, docker: DockerClient): Promise<void> {
  const statuses = await readStatuses(docker);
  await redis.set(
    fleetScaleStateKey(),
    JSON.stringify({ containers: Object.fromEntries(statuses), at: Date.now() }),
    'EX',
    FLEET_SCALE_STATE_TTL_SECONDS,
  );

  const desired = parseScaleDesired(await redis.get(fleetScaleDesiredKey()));
  if (desired === undefined) return;

  const actions = reconcile({
    managed,
    desired,
    statuses,
    busy: await readBusy(redis),
    failedStartAt,
    now: Date.now(),
  });

  for (const botId of managed) {
    if (!actions.missing.includes(botId)) cleared(`missing:${botId}`);
  }
  for (const botId of actions.missing) {
    reportOnce(`missing:${botId}`, () => {
      logger.warn(
        { botId, container: containerNameFor(botId) },
        'Wanted player has no container of ours; create it with `docker compose --profile players create`',
      );
    });
  }

  if (actions.start !== undefined) {
    const name = containerNameFor(actions.start);
    try {
      await docker.start(name);
      failedStartAt.delete(actions.start);
      logger.info({ botId: actions.start, container: name }, 'Started player');
    } catch (error) {
      failedStartAt.set(actions.start, Date.now());
      logger.error({ err: error, container: name }, 'Could not start player');
    }
  }

  if (actions.stop !== undefined) {
    const name = containerNameFor(actions.stop);
    try {
      await docker.stop(name);
      logger.info({ botId: actions.stop, container: name }, 'Stopped idle player');
    } catch (error) {
      logger.error({ err: error, container: name }, 'Could not stop player');
    }
  }
}

async function main(): Promise<void> {
  if (!env.SCALER_ENABLED) {
    // Stay up and do nothing, so `restart: unless-stopped` does not loop.
    logger.info('SCALER_ENABLED is off; every player runs all the time. Idle.');
    timer = setInterval(() => undefined, 60 * 60_000);
    return;
  }
  if (env.REDIS_URL === undefined) {
    logger.fatal('REDIS_URL is required for the scaler');
    process.exit(1);
  }

  const docker = createDockerClient({
    socketPath: env.DOCKER_SOCKET,
    allowed: new Set(managed.map((botId) => containerNameFor(botId))),
  });
  const redis = await connectRedis(createRedisClient({ url: env.REDIS_URL, logger }));
  logger.info({ managed, tickMs: env.SCALER_TICK_MS }, 'Scaler running');

  let running = false;
  const run = (): void => {
    if (running || stopping) return;
    running = true;
    tick(redis, docker)
      .catch((error: unknown) => {
        logger.warn({ err: error }, 'Scaler tick failed');
      })
      .finally(() => {
        running = false;
      });
  };
  run();
  timer = setInterval(run, env.SCALER_TICK_MS);

  const shutdown = (signal: string): void => {
    if (stopping) return;
    stopping = true;
    logger.info({ signal }, 'Scaler shutting down');
    if (timer !== undefined) clearInterval(timer);
    void closeRedis(redis).finally(() => process.exit(0));
  };
  process.on('SIGTERM', () => {
    shutdown('SIGTERM');
  });
  process.on('SIGINT', () => {
    shutdown('SIGINT');
  });
}

await main().catch((error: unknown) => {
  logger.fatal({ err: error }, 'Scaler failed to start');
  process.exit(1);
});
