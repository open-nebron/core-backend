import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activityFor, desktopGame, gameStart, setGame } from './activity.service.js';

const db = vi.hoisted(() => ({
  profile: vi.fn(), blocked: vi.fn(), presence: vi.fn(), follows: vi.fn(), grants: vi.fn(),
  redis: { mget: vi.fn(), get: vi.fn(), set: vi.fn(), del: vi.fn() },
}));
vi.mock('../../db/mongo.js', () => ({
  getProfilesCollection: () => ({ findOne: db.profile }),
  getDb: () => ({ collection: () => ({ find: () => ({ toArray: db.grants }) }) }),
}));
vi.mock('../../db/redis.js', () => ({ getRedisClient: () => db.redis }));
vi.mock('../social/block-filter.js', () => ({ isBlockedPair: db.blocked }));
vi.mock('../users/presence-privacy.js', () => ({ resolveProfilePresence: db.presence }));
vi.mock('../privacy/visibility.js', () => ({ getViewerRelationToTarget: db.follows }));

describe('activity', () => {
  const status = { kind: 'manual', title: 'A game', startedAt: 50 };
  beforeEach(() => {
    db.profile.mockResolvedValue({ userId: 'owner' });
    db.grants.mockResolvedValue([]);
    db.blocked.mockResolvedValue(false);
    db.follows.mockResolvedValue({ isFollowing: false, isFollowedBy: false });
    db.presence.mockResolvedValue('active');
    db.redis.mget.mockResolvedValue([JSON.stringify(status), null]);
  });
  afterEach(() => { vi.clearAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

  it('shows a single game and preserves its start across heartbeats', async () => {
    expect(gameStart({ id: 'a', startedAt: 10 }, 'a', 99)).toBe(10);
    expect(gameStart({ id: 'a', startedAt: 10 }, 'b', 99)).toBe(99);
    db.redis.get.mockResolvedValue(JSON.stringify(status));
    await desktopGame('owner', status.title);
    expect(db.redis.set).toHaveBeenCalledWith('activity:desktop:owner', expect.stringContaining('"startedAt":50'), 'EX', 90);
    await setGame('owner', null);
    expect(db.redis.del).toHaveBeenCalledWith('activity:manual:owner');
    expect(await activityFor('owner', 'viewer')).toEqual({ items: [status] });
  });

  it('hides activity from blocked, offline, private and hidden views', async () => {
    db.blocked.mockResolvedValueOnce(true);
    expect((await activityFor('owner', 'viewer')).items).toEqual([]);
    db.presence.mockResolvedValueOnce('offline');
    expect((await activityFor('owner', 'viewer')).items).toEqual([]);
    for (const privacy of [{ isPrivate: true }, { privacy: { showOnlineStatus: 'nobody' } }, { presenceVisibility: 'nobody' }]) {
      db.profile.mockResolvedValue({ userId: 'owner', ...privacy });
      expect((await activityFor('owner', 'viewer')).items).toEqual([]);
      expect((await activityFor('owner', 'owner')).items).toEqual([status]);
    }
  });

  it('only fetches enabled grants for the linked account and strips unrelated fields', async () => {
    vi.stubEnv('ZENUXS_HMAC_SECRET', 'test-secret');
    const track = { kind: 'spotify', id: 'abc', title: 'Title', artist: 'Artist', durationMs: 90000, progressMs: 1200, sampledAt: Date.now() };
    const fetch = vi.fn(async () => Response.json({ activity: { ...track, extra: true } }));
    vi.stubGlobal('fetch', fetch);
    db.redis.get.mockResolvedValue(null);
    db.redis.mget.mockResolvedValue([null, null]);
    db.grants.mockResolvedValue([{ provider: 'spotify', userId: 'owner', externalId: 'x', grantId: 'grant', enabled: true }]);
    expect((await activityFor('owner', 'viewer')).items).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
    db.profile.mockResolvedValue({ userId: 'owner', connectedAccounts: [{ provider: 'spotify', externalId: 'x' }] });
    const results = await Promise.all([activityFor('owner', 'viewer'), activityFor('owner', 'other')]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(results[0]).toEqual({ items: [track] });
  });
});
