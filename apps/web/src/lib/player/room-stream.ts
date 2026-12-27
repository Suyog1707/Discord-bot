'use client';

/**
 * Live state and commands for one voice room.
 *
 * Every bot-side change arrives as a full state snapshot over SSE, so the view
 * is a pure function of the latest event: no reconciliation, no polling.
 * Between events the position advances locally. If the stream drops,
 * EventSource reconnects by itself and the next snapshot corrects everything.
 *
 * Streams are shared: the room page and the player bar usually follow the same
 * room, and each open stream costs the server a Redis connection. A hidden tab
 * closes its stream, since nobody is looking.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import type {
  ApiResponse,
  PlayerEvent,
  PlayerSnapshot,
  TrackSnapshot,
} from '@discord-music/shared';

import { toast } from '@/components/ui/toast';

export type PlayerCommandInput =
  | { action: 'pause' | 'resume' | 'skip' | 'stop' | 'shuffle' | 'previous' }
  | { action: 'volume'; volume: number }
  | { action: 'jump' | 'remove'; position: number }
  | { action: 'loop'; mode: 'off' | 'track' | 'queue' };

interface RoomUpdate {
  readonly live: boolean;
  /** Undefined until this stream has delivered its first snapshot. */
  readonly snapshot?: { readonly state: PlayerSnapshot | null; readonly receivedAt: number };
}

interface RoomStream {
  readonly listeners: Set<(update: RoomUpdate) => void>;
  update: RoomUpdate;
  source: EventSource | null;
}

const streams = new Map<string, RoomStream>();

function publish(stream: RoomStream, update: RoomUpdate): void {
  stream.update = update;
  for (const listener of stream.listeners) listener(update);
}

function open(url: string, stream: RoomStream): void {
  if (stream.source !== null) return;
  const source = new EventSource(url);
  stream.source = source;
  source.onopen = () => {
    publish(stream, { ...stream.update, live: true });
  };
  source.onerror = () => {
    publish(stream, { ...stream.update, live: false });
  };
  source.onmessage = (message: MessageEvent<string>) => {
    let event: PlayerEvent;
    try {
      event = JSON.parse(message.data) as PlayerEvent;
    } catch {
      return;
    }
    publish(stream, { live: true, snapshot: { state: event.state, receivedAt: Date.now() } });
  };
}

function follow(url: string, listener: (update: RoomUpdate) => void): () => void {
  let stream = streams.get(url);
  if (stream === undefined) {
    stream = { listeners: new Set(), update: { live: false }, source: null };
    streams.set(url, stream);
  }
  const current = stream;
  current.listeners.add(listener);
  listener(current.update);

  const onVisibility = () => {
    if (document.visibilityState === 'visible') open(url, current);
    else {
      current.source?.close();
      current.source = null;
    }
  };
  onVisibility();
  document.addEventListener('visibilitychange', onVisibility);

  return () => {
    document.removeEventListener('visibilitychange', onVisibility);
    current.listeners.delete(listener);
    if (current.listeners.size > 0) return;
    current.source?.close();
    streams.delete(url);
  };
}

async function post(url: string, body: unknown): Promise<string | null> {
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const result = (await response.json()) as ApiResponse<unknown>;
    return result.success ? null : result.error.message;
  } catch {
    return 'Could not reach the server.';
  }
}

export interface Room {
  readonly state: PlayerSnapshot | null;
  readonly live: boolean;
  readonly positionMs: number;
  readonly send: (command: PlayerCommandInput) => void;
  /**
   * "Not like this song": a listener preference rather than server control, so
   * it goes to the user route and needs no Manage Server. The bot picks it up
   * and skips the track; `trackKey` is its own identity for the recording, so
   * the rejection survives the song arriving from a different provider.
   */
  readonly dislike: (track: TrackSnapshot) => void;
}

export function useRoom(
  guildId: string,
  voiceChannelId: string,
  initial: PlayerSnapshot | null,
  /** Used to say which room failed once this player has moved on or gone. */
  name?: string,
): Room {
  const url = `/api/server/${guildId}/events?room=${encodeURIComponent(voiceChannelId)}`;
  const [snapshot, setSnapshot] = useState(() => ({
    url,
    state: initial,
    receivedAt: Date.now(),
  }));
  const [live, setLive] = useState(false);
  // The same reading of the clock, so the first render has no time elapsed and
  // the server and the browser draw the same text.
  const [now, setNow] = useState(snapshot.receivedAt);
  /** The room on screen; null once unmounted. */
  const shown = useRef<string | null>(null);

  // Another room starts from its own seed, never from the last room's state.
  if (snapshot.url !== url) {
    const receivedAt = Date.now();
    setSnapshot({ url, state: initial, receivedAt });
    setNow(receivedAt);
    setLive(false);
  }

  useEffect(() => {
    shown.current = url;
    return () => {
      shown.current = null;
    };
  }, [url]);

  useEffect(
    () =>
      follow(url, (update) => {
        setLive(update.live);
        if (update.snapshot === undefined) return;
        setSnapshot({ url, ...update.snapshot });
        setNow(update.snapshot.receivedAt);
      }),
    [url],
  );

  const { state, receivedAt } = snapshot;
  const ticking = state?.current != null && !state.paused && !state.current.isStream;
  useEffect(() => {
    if (!ticking) return undefined;
    const timer = setInterval(() => {
      setNow(Date.now());
    }, 1000);
    return () => {
      clearInterval(timer);
    };
  }, [ticking]);

  /** Every failed command is told here, once, whichever players show the room. */
  const run = useCallback(
    (path: string, body: unknown) => {
      void post(path, body).then((message) => {
        if (message === null) return;
        const gone = shown.current !== url;
        toast.error(gone && name !== undefined ? `${name}: ${message}` : message);
      });
    },
    [url, name],
  );

  const send = useCallback(
    (command: PlayerCommandInput) => {
      // The room travels with every command; the bot routes on it.
      run(`/api/player/${guildId}`, { ...command, voiceChannelId });
    },
    [run, guildId, voiceChannelId],
  );

  const dislike = useCallback(
    (track: TrackSnapshot) => {
      run('/api/user/dislikes', {
        title: track.title,
        author: track.author,
        trackKey: track.trackKey,
        guildId,
        voiceChannelId,
        skipIfPlaying: true,
      });
    },
    [run, guildId, voiceChannelId],
  );

  const elapsed = (state?.positionMs ?? 0) + (ticking ? Math.max(now - receivedAt, 0) : 0);
  const positionMs = Math.min(elapsed, state?.current?.durationMs ?? 0);

  return { state, live, positionMs, send, dislike };
}
