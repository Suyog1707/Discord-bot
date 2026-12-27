// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';

const findMany = vi.hoisted(() => vi.fn());
vi.mock('@/lib/db', () => ({ getDb: () => ({ session: { findMany } }) }));

const { listSessions } = await import('./account');

describe('listSessions', () => {
  it('describes each session without giving away its token', async () => {
    const createdAt = new Date('2026-12-20T10:00:00Z');
    const expires = new Date('2027-01-19T10:00:00Z');
    const row = { ipAddress: null, createdAt, expires };
    findMany.mockResolvedValue([
      {
        ...row,
        id: 's1',
        sessionToken: 'secret-1',
        userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/140.0 Safari/537.36',
        location: 'Mumbai, IN',
      },
      { ...row, id: 's2', sessionToken: 'secret-2', userAgent: null, location: null },
    ]);

    const sessions = await listSessions('user-1', 'secret-1');
    expect(sessions[0]).toMatchObject({
      id: 's1',
      current: true,
      browser: 'Chrome',
      system: 'Windows',
      location: 'Mumbai, IN',
      signedInAt: createdAt,
      createdAt,
      expires,
    });
    expect(sessions[1]).toMatchObject({
      current: false,
      browser: null,
      system: null,
      location: null,
    });
    expect(JSON.stringify(sessions)).not.toContain('secret-');
  });
});
