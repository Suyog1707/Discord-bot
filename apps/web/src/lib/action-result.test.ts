import { describe, expect, it } from 'vitest';
import { InternalError, UpstreamError, type SkipReason } from '@discord-music/shared';

import {
  errorResult,
  importSuccessResult,
  syncSuccessResult,
  type SpotifyOutcome,
} from './action-result';

describe('action results', () => {
  const outcome = (patch: Partial<SpotifyOutcome> = {}): SpotifyOutcome => ({
    name: 'Road trip',
    status: 'updated',
    added: 0,
    removed: 0,
    total: 120,
    skipped: [],
    notRead: 0,
    ...patch,
  });
  const message = (patch: Partial<SpotifyOutcome>) => {
    const result = syncSuccessResult(outcome(patch));
    return result.status === 'success' ? result.message : '';
  };
  const skipped = (reason: SkipReason, count: number) =>
    Array.from({ length: count }, () => ({ title: 'T', artist: 'A', reason }));

  it('words a first import', () => {
    expect(importSuccessResult(outcome({ status: 'imported', added: 120 }))).toEqual({
      status: 'success',
      message: 'Imported “Road trip” with 120 songs.',
    });
    expect(message({ status: 'imported', total: 1 })).toBe('Imported “Road trip” with 1 song.');
  });

  it('words what a sync changed, leaving out a zero part', () => {
    expect(message({ added: 12, removed: 3 })).toBe('12 songs added, 3 removed.');
    expect(message({ added: 1 })).toBe('1 song added.');
    expect(message({ removed: 3 })).toBe('3 songs removed.');
    expect(message({})).toBe('Song order updated.');
    expect(message({ status: 'up_to_date' })).toBe('Already up to date.');
  });

  it('counts the skipped songs by reason', () => {
    const list = [
      ...skipped('playlist_full', 3),
      ...skipped('local_file', 2),
      ...skipped('not_music', 1),
      ...skipped('unavailable', 1),
    ];
    expect(message({ added: 2, skipped: list })).toBe(
      '2 songs added. 7 songs skipped: 2 local files, 1 not music, 1 unavailable on Spotify, ' +
        '3 over the 500-song limit.',
    );
    expect(message({ status: 'up_to_date', skipped: skipped('local_file', 1) })).toBe(
      'Already up to date. 1 song skipped: 1 local file.',
    );
  });

  it('says how many songs were not read', () => {
    expect(message({ added: 1, notRead: 20 })).toBe(
      '1 song added. 20 more songs on Spotify were not read.',
    );
    expect(message({ added: 1, notRead: 1 })).toBe(
      '1 song added. 1 more song on Spotify was not read.',
    );
  });

  it('passes through an expected AppError message (the Spotify 403 case)', () => {
    const message = 'Spotify denied access to this playlist or library.';
    expect(errorResult(new UpstreamError(message))).toEqual({ status: 'error', message });
  });

  it('hides internal details of unexpected errors', () => {
    const result = errorResult(new Error('connect ECONNREFUSED 10.0.0.5:5432 password=hunter2'));
    expect(result.status).toBe('error');
    expect(JSON.stringify(result)).not.toContain('hunter2');
    expect(JSON.stringify(errorResult(new InternalError('secret stack')))).not.toContain('secret');
  });
});
