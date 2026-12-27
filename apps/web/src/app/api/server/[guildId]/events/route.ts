/**
 * GET /api/server/:guildId/events — real-time player state (SSE).
 *
 * The realtime layer: the bot publishes a full state snapshot to Redis on
 * every player change; this stream relays the guild's events to the browser
 * as Server-Sent Events. SSE (rather than a raw WebSocket) keeps the
 * transport inside a standard route handler — no custom server — and the
 * validated POST /api/player/:guildId channel already carries commands the
 * other way, so together they form a full-duplex control link.
 *
 * Each connection opens a dedicated Redis subscriber (a subscribing
 * connection cannot multiplex regular commands), closed on client abort — so
 * the opening snapshot is read over the shared command connection instead.
 *
 * A stream outlives the check that opened it, so the session and the Manage
 * Server permission are looked at again every minute while it stays open.
 */
import {
  decodePlayerEvent,
  isAppError,
  PLAYER_EVENT_CHANNEL,
  playerStateKey,
  UpstreamError,
  ValidationError,
  type PlayerEvent,
} from '@discord-music/shared';
import { createRedisClient } from '@discord-music/shared/redis';
import { NextResponse, type NextRequest } from 'next/server';

import { withErrorHandling } from '@/lib/api';
import { currentSessionToken } from '@/lib/api-route';
import { requireUser } from '@/lib/auth/session';
import { requireManagedGuild } from '@/lib/authz';
import { getDb } from '@/lib/db';
import { getEnv } from '@/lib/env';
import { getLogger } from '@/lib/logger';
import { getRedis } from '@/lib/redis';
import { initialPlayerEvent } from '@/lib/sse';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** Keep intermediaries from closing an idle stream. */
const HEARTBEAT_MS = 25_000;
/** How often an open stream has to prove it is still allowed. */
const ACCESS_CHECK_MS = 60_000;
/** A check still unanswered after this counts as failed, so the next one runs. */
const ACCESS_CHECK_TIMEOUT_MS = 10_000;
/** Answers that mean the access is gone, as opposed to a check that failed. */
const ACCESS_LOST = new Set([401, 403, 404]);

export const GET = withErrorHandling(
  'GET /api/server/:guildId/events',
  async (request: NextRequest, context: { params: Promise<{ guildId: string }> }) => {
    const user = await requireUser();
    const { guildId } = await context.params;
    await requireManagedGuild(user.id, guildId);

    /**
     * Which room this stream is for.
     *
     * A server can be playing in several voice channels at once and each gets
     * its own dashboard, so a stream that relayed the whole guild would have
     * one room's events redrawing another's player. A query parameter rather
     * than a path segment, so the authorization above is untouched.
     */
    const room = request.nextUrl.searchParams.get('room');
    if (room === null || room === '') {
      throw new ValidationError('room is required — a live stream follows one voice channel.');
    }

    const redisUrl = getEnv().REDIS_URL;
    if (redisUrl === undefined) {
      throw new UpstreamError(
        'Live updates are unavailable: the realtime backend (Redis) is not configured.',
      );
    }

    const logger = getLogger('sse').child({ guildId, room, userId: user.id });
    const subscriber = createRedisClient({ url: redisUrl, logger });
    const encoder = new TextEncoder();
    // Read now: `cookies()` is not dependable once the response has started.
    const sessionToken = currentSessionToken(request);

    /** Whether the session that opened the stream still exists and may. */
    const stillAllowed = async (): Promise<boolean> => {
      if (sessionToken === null) return false;
      const session = await getDb().session.findUnique({
        where: { sessionToken },
        select: { userId: true, expires: true },
      });
      if (session?.userId !== user.id || session.expires.getTime() <= Date.now()) return false;
      await requireManagedGuild(user.id, guildId);
      return true;
    };

    /** Set by `start`, so that `cancel` can release everything too. */
    let close: () => void = () => undefined;

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        let closed = false;
        const cleanups: (() => void)[] = [];

        close = () => {
          if (closed) return;
          closed = true;
          for (const cleanup of cleanups) cleanup();
          subscriber.disconnect();
          try {
            controller.close();
          } catch {
            /* already closed by the runtime */
          }
        };

        // Listen before the first await: a signal that has already aborted
        // never fires again, and the subscriber would be left connected.
        request.signal.addEventListener('abort', close);
        if (request.signal.aborted) {
          close();
          return;
        }

        const send = (event: PlayerEvent) => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
          } catch {
            close();
          }
        };

        // `close` can run during either await, and sets this from outside.
        const gone = () => closed;
        try {
          await subscriber.connect();
          if (!gone()) await subscriber.subscribe(PLAYER_EVENT_CHANNEL);
        } catch (error) {
          if (!gone()) logger.warn({ err: error }, 'SSE Redis subscribe failed');
          close();
          return;
        }
        if (gone()) {
          // Connected after it was closed: drop the connection again.
          subscriber.disconnect();
          return;
        }

        subscriber.on('message', (channel: string, raw: string) => {
          if (channel !== PLAYER_EVENT_CHANNEL) return;
          const event = decodePlayerEvent(raw);
          // Both ids must match: this stream follows one room, and the
          // channel carries every room of every server.
          if (event !== null && event.guildId === guildId && event.voiceChannelId === room) {
            send(event);
          }
        });

        const heartbeat = setInterval(() => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(': ping\n\n'));
          } catch {
            close();
          }
        }, HEARTBEAT_MS);
        cleanups.push(() => {
          clearInterval(heartbeat);
        });

        let checking = false;
        let timeout: ReturnType<typeof setTimeout> | undefined;
        const accessCheck = setInterval(() => {
          if (closed || checking) return;
          checking = true;
          // Handles its own outcome, so an answer that arrives after the time
          // limit still closes a stream that lost access, and never rejects.
          const answered = stillAllowed()
            .then((allowed) => {
              if (!allowed) close();
            })
            .catch((error: unknown) => {
              if (isAppError(error) && ACCESS_LOST.has(error.statusCode)) close();
              // Discord or the database is briefly down: try again next time.
              else logger.warn({ err: error }, 'SSE access check failed');
            });
          const timedOut = new Promise<void>((resolve) => {
            timeout = setTimeout(() => {
              logger.warn('SSE access check timed out');
              resolve();
            }, ACCESS_CHECK_TIMEOUT_MS);
          });
          void Promise.race([answered, timedOut]).finally(() => {
            clearTimeout(timeout);
            checking = false;
          });
        }, ACCESS_CHECK_MS);
        cleanups.push(() => {
          clearInterval(accessCheck);
          clearTimeout(timeout);
        });

        // Opening snapshot, deliberately read *after* subscribing: the bot
        // retains the latest full state under a per-room key, and reading it
        // second means an event landing in the gap is merely delivered twice.
        // Full-state events make that duplication harmless — a missed event is
        // the only real failure, and subscribe-first rules it out. A read over
        // the subscriber would be rejected (subscribed connections take no
        // commands), so this uses the shared command client. Reconnects get a
        // fresh snapshot by construction, with no extra resume protocol.
        try {
          const raw = (await getRedis()?.get(playerStateKey(guildId, room))) ?? null;
          const initial = initialPlayerEvent(raw, guildId, room);
          if (initial !== null) send(initial);
        } catch (error) {
          // A missing snapshot is not worth dropping a working stream over:
          // the dashboard keeps its server-rendered state and the next event
          // corrects it.
          logger.warn({ err: error }, 'SSE initial snapshot read failed');
        }
      },
      cancel() {
        close();
      },
    });

    return new NextResponse(stream, {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      },
    });
  },
);
