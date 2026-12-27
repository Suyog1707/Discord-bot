// @vitest-environment node
import { expect, it, vi } from 'vitest';

import { sendPlayerCommand } from './player';

vi.mock('@/lib/authz', () => ({ requireManagedGuild: vi.fn() }));
vi.mock('@/lib/redis', () => ({
  getRedis: () => ({
    // Nobody owns the room, but a player bot has checked in.
    get: () => Promise.resolve(null),
    smembers: () => Promise.resolve(['1']),
    mget: () => Promise.resolve(['{}']),
  }),
}));

it('names the commands without backticks, as the message is shown as plain text', async () => {
  await expect(
    sendPlayerCommand('u', '123456789012345678', '223456789012345678', '323456789012345678', {
      action: 'skip',
    }),
  ).rejects.toThrow(
    'The bot is not in that voice channel any more. Use /play or /join to bring it back.',
  );
});
