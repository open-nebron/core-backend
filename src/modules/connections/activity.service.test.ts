import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { followingMusic, activityFor, updateMusic, desktopGame, gameStart } from './activity.service.js';

import { canSee, defaultPrivacy, showGame, privacySchema } from './activity-privacy.js';

const db = vi.hoisted(() => ({
  edges: vi.fn(), settings: vi.fn(), profile: vi.fn(), blocked: vi.fn(), presence: vi.fn(), follows: vi.fn(), grants: vi.fn(),
  redis: { mget:vi.fn(), multi: vi.fn(), eval: vi.fn(), exec: vi.fn(), get: vi.fn(), set: vi.fn(), del: vi.fn() },
}));
vi.mock('../../db/mongo.js', () => ({
  getFollowsCollection:()=>({find:db.edges}),
  getProfilesCollection: () => ({ findOne: db.profile }),
  getDb: () => ({ collection: () => ({ findOne: db.settings, find: () => ({ toArray: db.grants }) }) }),
}));
vi.mock('../../db/redis.js', () => ({ getRedisClient: () => db.redis }));
vi.mock('../social/block-filter.js', () => ({ isBlockedPair: db.blocked }));
vi.mock('../users/presence-privacy.js', () => ({ resolveProfilePresence: db.presence }));
vi.mock('../privacy/visibility.js', () => ({ getViewerRelationToTarget: db.follows }));

describe('activity', () => {
  const status = { kind: 'desktop', title: 'Factorio', startedAt: 50 };
  beforeEach(() => {
    db.profile.mockResolvedValue({ userId: 'owner' });
    db.grants.mockResolvedValue([]);
    db.blocked.mockResolvedValue(false);
    db.follows.mockResolvedValue({ isFollowing: false, isFollowedBy: false });
    db.presence.mockResolvedValue('active');
    db.settings.mockResolvedValue({ settings: defaultPrivacy });
    db.follows.mockResolvedValue({ isFollowing: true, isFollowedBy: true });
    db.redis.get.mockImplementation(async key => key.startsWith('activity:desktop:') ? JSON.stringify(status) : null);
  });
  afterEach(() => { vi.clearAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

  it('limits home music to active, visible follows and honors opt-outs',async()=>{
    const track={kind:'zenuxs',id:'sample',artist:'Artist',title:'Test',progressMs:1000,durationMs:90000,sampledAt:Date.now()};
    db.edges.mockReturnValue([{followingId:'owner'},{followingId:'idle'}]);
    db.profile.mockResolvedValue({userId:'owner',username:'test'});
    db.redis.mget.mockResolvedValue([JSON.stringify(track),null]);
    expect(await followingMusic('viewer')).toEqual({listeners:[{username:'test',track}]});
    expect(db.edges).toHaveBeenCalledWith({followerId:'viewer'},expect.anything());
    db.blocked.mockResolvedValueOnce(true);
    expect(await followingMusic('viewer')).toEqual({listeners:[]});
    db.settings.mockResolvedValueOnce({settings:{...defaultPrivacy,paused:true}});
    expect(await followingMusic('viewer')).toEqual({listeners:[]});
    db.follows.mockResolvedValueOnce({isFollowing:true,isFollowedBy:false});
    expect(await followingMusic('viewer')).toEqual({listeners:[]});
    db.redis.mget.mockResolvedValue([JSON.stringify({...track,sampledAt:Date.now()-80000}),null]);
    expect(await followingMusic('viewer')).toEqual({listeners:[]});
  });

  it('expires Zenuxs tracks and applies music privacy independently of game visibility', async () => {
    const sample = { id:'demo-1', title:'Example', artist:'Test', progressMs:5000, durationMs:90000 };
    db.redis.multi.mockReturnValue(db.redis);
    db.redis.set.mockReturnValue(db.redis);
    await updateMusic('owner', sample, 'player');
    expect(db.redis.set).toHaveBeenCalledWith('activity:zenuxs:owner', expect.any(String), 'EX', 75);
    expect(db.redis.exec).toHaveBeenCalledOnce();
    db.redis.get.mockImplementation(async key => key.startsWith('activity:zenuxs:') ? db.redis.set.mock.calls[1][1] : null);
    expect(await activityFor('owner','viewer')).toMatchObject({items:[{kind:'zenuxs',...sample}]});
    db.settings.mockResolvedValue({ settings: { ...defaultPrivacy, music: {...defaultPrivacy.music, exclude:['viewer']} } });
    expect(await activityFor('owner','viewer')).toEqual({items:[]});
    await updateMusic('owner',null,'player');
    expect(db.redis.eval).toHaveBeenCalledWith(expect.any(String),2,'music:source:owner','activity:zenuxs:owner','player');
  });

  it('shows a single game and preserves its start across heartbeats', async () => {
    expect(gameStart({ id: 'a', startedAt: 10 }, 'a', 99)).toBe(10);
    expect(gameStart({ id: 'a', startedAt: 10 }, 'b', 99)).toBe(99);
    db.redis.get.mockImplementation(async key => key.startsWith('activity:desktop:') ? JSON.stringify(status) : null);
    await desktopGame('owner', 'factorio');
    expect(db.redis.set).toHaveBeenCalledWith('activity:desktop:owner', expect.stringContaining('"startedAt":50'), 'EX', 90);
    await expect(desktopGame('owner', 'arbitrary title')).rejects.toThrow(/Unknown desktop game/);
    await desktopGame('owner', null);
    expect(db.redis.del).toHaveBeenCalledWith('activity:desktop:owner');
    expect(await activityFor('owner', 'viewer')).toEqual({ items: [status] });
  });

  it('hides activity from blocked, offline, private and hidden views', async () => {
    db.blocked.mockResolvedValueOnce(true);
    expect((await activityFor('owner', 'viewer')).items).toEqual([]);
    db.presence.mockResolvedValueOnce('offline');
    expect((await activityFor('owner', 'viewer')).items).toEqual([]);
    db.follows.mockResolvedValue({ isFollowing: false, isFollowedBy: false });
    for (const privacy of [{ isPrivate: true }, { privacy: { showOnlineStatus: 'nobody' } }, { presenceVisibility: 'nobody' }]) {
      db.profile.mockResolvedValue({ userId: 'owner', ...privacy });
      expect((await activityFor('owner', 'viewer')).items).toEqual([]);
      expect((await activityFor('owner', 'owner')).items).toEqual([status]);
    }
  });

  it('enforces opt-outs across devices and keeps detected titles private', async () => {
    for (const change of [
      { paused: true }, { showNewGames: false }, { rules: [{ title: 'factorio', show: false }] },
      { games: { ...defaultPrivacy.games, exclude: ['viewer'] } },
    ]) {
      db.settings.mockResolvedValue({ settings: { ...defaultPrivacy, ...change } });
      expect(await activityFor('owner', 'viewer')).toEqual({ items: [] });
      expect(await activityFor('owner', 'owner')).toMatchObject({ detected: { title: 'Factorio' } });
    }
  });

  it('matches game rules by Steam ID or title and supports allow-only mode', () => {
    const settings = { ...defaultPrivacy, showNewGames: false, rules: [{ title: 'Game', steamId: '123', show: true }] };
    expect(showGame(settings, 'Other')).toBe(false);
    expect(showGame(settings, 'Game')).toBe(true);
    expect(showGame(settings, 'Localized', '123')).toBe(true);
    expect(privacySchema.safeParse({ ...settings, games: { audience: 'open' } }).success).toBe(false);
  });

  it('separates follower directions and makes exclusions stronger than an allow list', () => {
    const viewer = { isFollowing: true, isFollowedBy: false };
    const policy = { ...defaultPrivacy.music, allow: ['viewer'] };
    expect(canSee(policy, 'viewer', viewer)).toBe(false);
    expect(canSee({ ...policy, audience: 'followers' }, 'viewer', viewer)).toBe(true);
    expect(canSee({ ...policy, audience: 'following' }, 'viewer', viewer)).toBe(false);
    expect(canSee({ ...policy, audience: 'selected' }, 'viewer', viewer)).toBe(true);
    expect(canSee({ ...policy, audience: 'selected', exclude: ['viewer'] }, 'viewer', viewer)).toBe(false);
    expect(canSee({ ...policy, audience: 'nobody' }, 'viewer', viewer)).toBe(false);
  });

  it('only fetches enabled grants for the linked account and strips unrelated fields', async () => {
    vi.stubEnv('ZENUXS_HMAC_SECRET', 'test-secret');
    const track = { kind: 'spotify', id: 'abc', title: 'Title', artist: 'Artist', durationMs: 90000, progressMs: 1200, sampledAt: Date.now() };
    const fetch = vi.fn(async () => Response.json({ activity: { ...track, extra: true } }));
    vi.stubGlobal('fetch', fetch);
    db.redis.get.mockResolvedValue(null);

    db.grants.mockResolvedValue([{ provider: 'spotify', userId: 'owner', externalId: 'x', grantId: 'grant', enabled: true }]);
    expect((await activityFor('owner', 'viewer')).items).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
    db.profile.mockResolvedValue({ userId: 'owner', connectedAccounts: [{ provider: 'spotify', externalId: 'x' }] });
    db.settings.mockResolvedValueOnce({ settings: { ...defaultPrivacy, music: { ...defaultPrivacy.music, audience: 'nobody' } } });
    expect(await activityFor('owner', 'viewer')).toEqual({ items: [] });
    expect(fetch).not.toHaveBeenCalled();
    const results = await Promise.all([activityFor('owner', 'viewer'), activityFor('owner', 'other')]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(results[0]).toEqual({ items: [track] });
  });
});
