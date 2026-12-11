import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockGet = vi.fn();

vi.mock('../../db/redis.js', () => ({
  getRedisClient: () => ({
    get: mockGet,
  }),
}));

import { resolveProfilePresence } from './presence-privacy.js';

describe('resolveProfilePresence', () => {
  beforeEach(() => {
    mockGet.mockReset();
  });

  it('always returns true state for self-view even when hidden or nobody', async () => {
    mockGet.mockResolvedValue('hidden');
    const res = await resolveProfilePresence({
      targetUserId: 'u1',
      viewerId: 'u1',
      presenceVisibility: 'nobody',
      isBlocked: false,
    });
    expect(res).toBe('hidden');
  });

  it('returns offline for blocked viewers', async () => {
    mockGet.mockResolvedValue('active');
    const res = await resolveProfilePresence({
      targetUserId: 'u1',
      viewerId: 'u2',
      presenceVisibility: 'everyone',
      isBlocked: true,
    });
    expect(res).toBe('offline');
  });

  it('returns offline to others when status is hidden', async () => {
    mockGet.mockResolvedValue('hidden');
    const res = await resolveProfilePresence({
      targetUserId: 'u1',
      viewerId: 'u2',
      presenceVisibility: 'everyone',
      isFollowingViewer: true,
      isFollowedByViewer: true,
    });
    expect(res).toBe('offline');
  });

  it('enforces followers, mutuals, and nobody policies', async () => {
    mockGet.mockResolvedValue('focus');

    expect(
      await resolveProfilePresence({
        targetUserId: 'u1',
        viewerId: 'u2',
        presenceVisibility: 'followers',
        isFollowedByViewer: true,
      })
    ).toBe('focus');

    expect(
      await resolveProfilePresence({
        targetUserId: 'u1',
        viewerId: 'u2',
        presenceVisibility: 'followers',
        isFollowedByViewer: false,
      })
    ).toBe('offline');

    expect(
      await resolveProfilePresence({
        targetUserId: 'u1',
        viewerId: 'u2',
        presenceVisibility: 'mutuals',
        isFollowedByViewer: true,
        isFollowingViewer: false,
      })
    ).toBe('offline');

    expect(
      await resolveProfilePresence({
        targetUserId: 'u1',
        viewerId: 'u2',
        presenceVisibility: 'mutuals',
        isFollowedByViewer: true,
        isFollowingViewer: true,
      })
    ).toBe('focus');

    expect(
      await resolveProfilePresence({
        targetUserId: 'u1',
        viewerId: 'u2',
        presenceVisibility: 'nobody',
        isFollowedByViewer: true,
        isFollowingViewer: true,
      })
    ).toBe('offline');
  });
});
