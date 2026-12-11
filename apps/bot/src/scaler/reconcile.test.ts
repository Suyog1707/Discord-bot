import type { ContainerStatus } from '@discord-music/shared';
import { describe, expect, it } from 'vitest';

import { reconcile, START_RETRY_AFTER_MS, type ReconcileInput } from './reconcile.js';

const MANAGED = ['player-4', 'player-5', 'player-6', 'player-7'];

function input(overrides: Partial<ReconcileInput>): ReconcileInput {
  return {
    managed: MANAGED,
    desired: { running: [], at: 0 },
    statuses: new Map<string, ContainerStatus>(MANAGED.map((botId) => [botId, 'stopped'])),
    busy: new Set(),
    failedStartAt: new Map(),
    now: 1_000_000,
    ...overrides,
  };
}

function statuses(entries: Record<string, ContainerStatus>): Map<string, ContainerStatus> {
  return new Map([
    ...MANAGED.map((botId) => [botId, 'stopped'] as const),
    ...Object.entries(entries),
  ]);
}

describe('reconcile', () => {
  it('does nothing without an order', () => {
    const actions = reconcile(
      input({ desired: undefined, statuses: statuses({ 'player-6': 'running' }) }),
    );
    expect(actions).toEqual({ start: undefined, stop: undefined, missing: [] });
  });

  it('starts a wanted player that is stopped', () => {
    expect(reconcile(input({ desired: { running: ['player-4'], at: 0 } })).start).toBe('player-4');
  });

  it('starts one player per tick, first in roster order', () => {
    const actions = reconcile(input({ desired: { running: ['player-5', 'player-4'], at: 0 } }));
    expect(actions.start).toBe('player-4');
  });

  it('stops one unwanted running player per tick, from the end of the roster', () => {
    const actions = reconcile(
      input({ statuses: statuses({ 'player-4': 'running', 'player-6': 'running' }) }),
    );
    expect(actions.stop).toBe('player-6');
  });

  it('never stops a player that is playing or promised a room, whatever the order says', () => {
    const actions = reconcile(
      input({
        statuses: statuses({ 'player-4': 'running', 'player-5': 'running' }),
        busy: new Set(['player-4', 'player-5']),
      }),
    );
    expect(actions.stop).toBeUndefined();
  });

  it('waits before retrying a start that failed', () => {
    const base = { desired: { running: ['player-4'], at: 0 } };
    expect(
      reconcile(input({ ...base, failedStartAt: new Map([['player-4', 1_000_000 - 1_000]]) }))
        .start,
    ).toBeUndefined();
    expect(
      reconcile(
        input({
          ...base,
          failedStartAt: new Map([['player-4', 1_000_000 - START_RETRY_AFTER_MS]]),
        }),
      ).start,
    ).toBe('player-4');
  });

  it('reports a wanted player whose container was never created', () => {
    const actions = reconcile(
      input({
        desired: { running: ['player-4'], at: 0 },
        statuses: statuses({ 'player-4': 'missing' }),
      }),
    );
    expect(actions).toEqual({ start: undefined, stop: undefined, missing: ['player-4'] });
  });

  it('leaves alone a wanted player that is already running', () => {
    const actions = reconcile(
      input({
        desired: { running: ['player-4'], at: 0 },
        statuses: statuses({ 'player-4': 'running' }),
      }),
    );
    expect(actions).toEqual({ start: undefined, stop: undefined, missing: [] });
  });
});
