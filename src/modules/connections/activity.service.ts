import { createHash, createHmac } from 'node:crypto';
import { z } from 'zod';
import { getFollowsCollection, getDb, getProfilesCollection, type ProfileDocument } from '../../db/mongo.js';
import { getRedisClient } from '../../db/redis.js';
import { AppError, BadRequestError } from '../../utils/errors.js';
import { resolveProfilePresence } from '../users/presence-privacy.js';
import { getViewerRelationToTarget } from '../privacy/visibility.js';
import { isBlockedPair } from '../social/block-filter.js';

import { canSee, getPrivacy, showGame, desktopGames } from './activity-privacy.js';

export const activityProvider = z.enum(['spotify', 'steam']);
type Provider = z.infer<typeof activityProvider>;
type Grant = { _id: string; provider: Provider; userId: string; grantId: string; enabled: boolean; externalId: string };
const grants = () => getDb().collection<Grant>('activity_grants');
const endpoint = (process.env.ZENUXS_ACCOUNT_URL || 'https://api.auth.zenuxs.in').replace(/\/+$/, '');
const unavailable = () => new AppError(503, 'activity_unavailable', 'This activity provider is currently unavailable.');

async function accounts(params: Record<string, string>) {
  const secret = process.env.ZENUXS_HMAC_SECRET?.trim();
  if (!secret) throw unavailable();
  const body = JSON.stringify(params);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const service = 'nebron-activity';
  const hash = createHash('sha256').update(body).digest('hex');
  const signature = createHmac('sha256', secret).update([service, timestamp, '', hash].join('\n')).digest('hex');
  const response = await fetch(endpoint + '/chatapp/connect/activity', {
    method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(7500),
    headers: { 'content-type': 'application/json', 'x-zenuxs-service': service,
      'x-zenuxs-timestamp': timestamp, 'x-zenuxs-signature': signature },
  }).catch(() => { throw unavailable(); });
  if (response.status === 410) throw new BadRequestError('Reconnect this provider', 'grant_expired');
  if (!response.ok) throw unavailable();
  return await response.json() as Record<string, unknown>;
}

export async function providers() {
  const result = await accounts({ action: 'providers' });
  return { providers: z.array(activityProvider).parse(result.providers) };
}

export async function startActivity(userId: string, provider: Provider) {
  const { url } = await accounts({ action: 'start', userId, provider });
  if (typeof url !== 'string' || new URL(url).origin !==
      (provider === 'steam' ? 'https://steamcommunity.com' : 'https://accounts.spotify.com')) throw unavailable();
  return { url };
}

async function revoke(grant: Grant) {
  const { provider, userId, grantId } = grant;
  await accounts({ action: 'revoke', userId, grantId, provider }).catch(() => undefined);
}

export async function linkActivity(userId: string, provider: Provider, grantId: string, externalId: string) {
  await accounts({ action: 'claim', userId, provider, grantId });
  const _id = userId + ':' + provider;
  const previous = await grants().findOneAndReplace({ _id },
    { userId, provider, grantId, externalId, enabled: false }, { upsert: true, returnDocument: 'before' });
  if (previous) await revoke(previous);
}

export async function unlinkActivity(userId: string, provider: Provider) {
  const old = await grants().findOneAndDelete({ _id: userId + ':' + provider });
  if (old) await revoke(old);
}

export async function setSharing(userId: string, provider: Provider, enabled: boolean) {
  const grant = await grants().findOneAndUpdate({ _id: userId + ':' + provider }, { $set: { enabled } });
  if (!grant) throw new BadRequestError('Connect this account first');
  await getRedisClient().del('activity:data:' + grant.grantId, 'activity:game:' + grant.grantId);
}

export async function desktopGame(userId: string, gameId: string | null) {
  const redis = getRedisClient();
  const key = 'activity:desktop:' + userId;
  if (gameId === null) return redis.del(key);
  const title = desktopGames.find(g => g.id === gameId)?.title;
  if (!title) throw new BadRequestError('Unknown desktop game');
  const previous = await redis.get(key);
  const now = Date.now();
  const last = previous ? JSON.parse(previous) : null;
  const startedAt = last?.title === title ? last.startedAt : now;
  return redis.set(key, JSON.stringify({ kind: 'desktop', title, startedAt, expiresAt: now + 90000 }), 'EX', 90);
}

const track = z.object({
  kind: z.literal('spotify'), id: z.string().regex(/^[a-zA-Z0-9]+$/), title: z.string().max(500),
  artist: z.string().max(1500), artwork: z.string().regex(/^https:\/\/i\.scdn\.co\//).optional().catch(undefined),
  sampledAt: z.number(), progressMs: z.number().nonnegative(), durationMs: z.number().positive(),
});
const game = z.object({
  kind: z.literal('steam'), id: z.string().regex(/^\d+$/), title: z.string().max(300), sampledAt: z.number(),
});

export function gameStart(previous: { id: string; startedAt: number } | null, id: string, now: number) {
  return previous?.id === id ? previous.startedAt : now;
}

async function sample(grant: Grant) {
  const { grantId, userId, provider } = grant;
  const redis = getRedisClient();
  const key = 'activity:data:' + grantId;
  const session = 'activity:game:' + grantId;
  const cached = await redis.get(key);
  if (cached) return JSON.parse(cached);
  const { activity } = await accounts({ action: 'read', grantId, userId, provider });
  let value = null;
  if (provider === 'spotify') value = track.nullable().parse(activity);
  else if (activity) {
    const parsed = game.parse(activity);
    const last = await redis.get(session);
    const startedAt = gameStart(last && JSON.parse(last), parsed.id, Date.now());
    await redis.set(session, JSON.stringify({ id: parsed.id, startedAt }), 'EX', 120);
    value = { ...parsed, startedAt };
  } else await redis.del(session);
  await redis.set(key, JSON.stringify(value), 'EX', provider === 'spotify' ? 12 : 28);
  return value;
}

const inFlight = new Map<string, Promise<unknown>>();
function sharedSample(grant: Grant) {
  const current = inFlight.get(grant.grantId);
  if (current) return current;
  const pending = sample(grant).finally(() => inFlight.delete(grant.grantId));
  inFlight.set(grant.grantId, pending);
  return pending;
}

async function visibleRelation(profile: ProfileDocument, viewerId: string) {
  const { userId, privacy, presenceVisibility } = profile;
  if (viewerId === userId) return { isFollowing: true, isFollowedBy: true };
  if (profile.isBanned || privacy?.showOnlineStatus === 'nobody' ||
      presenceVisibility === 'nobody' || await isBlockedPair(viewerId, userId)) return false;
  const relation = await getViewerRelationToTarget(viewerId, userId);
  if (profile.isPrivate && !relation.isFollowing) return false;
  if (privacy?.showOnlineStatus === 'contacts' && !(relation.isFollowing && relation.isFollowedBy)) return false;
  return (await resolveProfilePresence({ targetUserId: userId, viewerId, presenceVisibility,
    isFollowedByViewer: relation.isFollowing, isFollowingViewer: relation.isFollowedBy })) !== 'offline' ? relation : false;
}

export async function activityFor(userId: string, viewerId: string) {
  const ids = ['spotify', 'steam'].map(provider => userId + ':' + provider);
  const [rows, desktop, zenuxs] = await Promise.all([
    grants().find({ _id: { $in: ids }, enabled: true }).toArray(),
    getRedisClient().get('activity:desktop:' + userId),
    getRedisClient().get('activity:zenuxs:' + userId),
  ]);
  if (!zenuxs && !desktop && !rows.length) return { items: [] };
  const self = userId === viewerId;
  const [profile, settings] = await Promise.all([
    getProfilesCollection().findOne({ userId }, {
      projection: { userId: 1, isPrivate: 1, isBanned: 1, privacy: 1, presenceVisibility: 1, connectedAccounts: 1 },
    }),
    getPrivacy(userId),
  ]);
  if (!profile || (!self && settings.paused)) return { items: [] };
  const relation = await visibleRelation(profile, viewerId);
  if (!relation) return { items: [] };
  const games = canSee(settings.games, viewerId, relation);
  const music = canSee(settings.music, viewerId, relation);
  const enabled = rows.filter(g => g.enabled && profile.connectedAccounts?.some(a =>
    a.provider === g.provider && a.externalId === g.externalId));
  const errors: string[] = [];
  const candidates = enabled.filter(g => self || (g.provider === 'spotify' ? music : games));
  const samples = await Promise.all(candidates.map(async g => {
    try { return await sharedSample(g); }
    catch { errors.push(g.provider); return null; }
  }));
  const items: unknown[] = [];
  if (zenuxs && (self || music)) items.push(JSON.parse(zenuxs));
  let detected: { title: string; steamId?: string } | undefined;
  for (const sample of samples) {
    const item = sample as { kind: 'steam' | 'spotify'; id: string; title: string } | null;
    if (!item) continue;
    if (item.kind === 'steam') {
      detected = { title: item.title, steamId: item.id };
      if (!showGame(settings, item.title, item.id)) continue;
    }
    items.push(item);
  }
  // A hidden Steam game must not reappear through the local detector.
  if (!detected && desktop && (self || games)) {
    const local = JSON.parse(desktop);
    detected = { title: local.title };
    if (showGame(settings, local.title)) items.push(local);
  }
  return { items, ...(self ? { enabled: enabled.map(g => g.provider), errors, detected } : {}) };
}


const zenuxsTrack = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
  title: z.string().min(1).max(256),
  artist: z.string().max(160),
  durationMs: z.number().int().positive().max(86400000),
  progressMs: z.number().int().min(0).max(86400000),
}).strict();

export async function updateMusic(userId: string, input: unknown, source: string) {
  const sample = zenuxsTrack.nullable().parse(input);
  const key = 'activity:zenuxs:' + userId;
  const redis = getRedisClient();
  const owner = 'music:source:' + userId;
  if (!sample) {
    // A paused or closing tab must never stop another device's track.
    await redis.eval("if redis.call('get',KEYS[1]) == ARGV[1] then return redis.call('del',KEYS[1],KEYS[2]) end return 0",2,owner,key,source);
    return;
  }
  await redis.multi().set(owner,source,'EX',75)
    .set(key,JSON.stringify({...sample,kind:'zenuxs',sampledAt:Date.now()}),'EX',75).exec();
}

const musicSample = zenuxsTrack.extend({kind:z.literal('zenuxs'),sampledAt:z.number()});

// Batched Redis reads avoid starting external provider requests for every follow.
export async function followingMusic(viewerId: string) {
  const cursor = getFollowsCollection().find({followerId:viewerId}, {projection:{followingId:1}});
  const listeners: {username:string;track:z.infer<typeof musicSample>}[] = [];
  async function batch(ids:string[]) {
    const samples = await getRedisClient().mget(...ids.map(id=>'activity:zenuxs:'+id));
    const active = samples.flatMap((raw,i)=>{
      if (!raw) return [];
      const parsed = musicSample.safeParse(JSON.parse(raw));
      if (!parsed.success) return [];
      const track = parsed.data;
      const age = Date.now()-track.sampledAt;
      return age >= 75000 || track.progressMs+age >= track.durationMs ? [] : [{userId:ids[i],track}];
    });
    for (let i=0;i<active.length && listeners.length<12;i+=6) {
      const rows = await Promise.all(active.slice(i,i+6).map(async ({userId,track})=>{
        const [profile,settings] = await Promise.all([
          getProfilesCollection().findOne({userId},{projection:{
            username:1,userId:1,isPrivate:1,isBanned:1,privacy:1,presenceVisibility:1,
          }}),getPrivacy(userId),
        ]);
        if (!profile?.username || settings.paused) return;
        const relation = await visibleRelation(profile,viewerId);
        if (relation && relation.isFollowing && canSee(settings.music,viewerId,relation)) {
          return {username:profile.username,track};
        }
        return undefined;
      }));
      for (const row of rows) if (row) listeners.push(row);
    }
  }
  let ids:string[]=[];
  for await (const follow of cursor) {
    ids.push(follow.followingId);
    if (ids.length<256) continue;
    await batch(ids);
    ids=[];
    if (listeners.length>=12) break;
  }
  if (ids.length) await batch(ids);
  return {listeners:listeners.slice(0,12)};
}
