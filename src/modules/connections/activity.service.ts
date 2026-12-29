import { createHash, createHmac } from 'node:crypto';
import { z } from 'zod';
import { getDb, getProfilesCollection, type ProfileDocument } from '../../db/mongo.js';
import { getRedisClient } from '../../db/redis.js';
import { AppError, BadRequestError } from '../../utils/errors.js';
import { resolveProfilePresence } from '../users/presence-privacy.js';
import { getViewerRelationToTarget } from '../privacy/visibility.js';
import { isBlockedPair } from '../social/block-filter.js';

export const activityProvider = z.enum(['spotify', 'steam']);
type Provider = z.infer<typeof activityProvider>;
type Grant = { _id: string; provider: Provider; userId: string; grantId: string; enabled: boolean; externalId: string };
const grants = () => getDb().collection<Grant>('activity_grants');
const endpoint = (process.env.ZENUXS_ACCOUNT_URL || 'https://api.auth.zenuxs.in').replace(/\/+$/, '');
const manualKey = (userId: string) => 'activity:manual:' + userId;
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

export async function setGame(userId: string, title: string | null) {
  const redis = getRedisClient();
  if (!title) return redis.del(manualKey(userId));
  const startedAt = Date.now();
  return redis.set(manualKey(userId), JSON.stringify({
    kind: 'manual', title, startedAt, expiresAt: startedAt + 4 * 3600000,
  }), 'EX', 4 * 3600);
}

export async function desktopGame(userId: string, title: string | null) {
  const redis = getRedisClient();
  const key = 'activity:desktop:' + userId;
  if (!title) return redis.del(key);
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

async function visible(profile: ProfileDocument, viewerId: string) {
  const { userId, privacy, presenceVisibility } = profile;
  if (viewerId === userId) return true;
  if (profile.isBanned || privacy?.showOnlineStatus === 'nobody' ||
      presenceVisibility === 'nobody' || await isBlockedPair(viewerId, userId)) return false;
  const relation = await getViewerRelationToTarget(viewerId, userId);
  if (profile.isPrivate && !relation.isFollowing) return false;
  if (privacy?.showOnlineStatus === 'contacts' && !(relation.isFollowing && relation.isFollowedBy)) return false;
  return (await resolveProfilePresence({ targetUserId: userId, viewerId, presenceVisibility,
    isFollowedByViewer: relation.isFollowing, isFollowingViewer: relation.isFollowedBy })) !== 'offline';
}

export async function activityFor(userId: string, viewerId: string) {
  const ids = ['spotify', 'steam'].map(provider => userId + ':' + provider);
  const [rows, [manual, desktop]] = await Promise.all([
    grants().find({ _id: { $in: ids }, enabled: true }).toArray(),
    getRedisClient().mget(manualKey(userId), 'activity:desktop:' + userId),
  ]);
  if (!manual && !desktop && !rows.length) return { items: [] };
  const profile = await getProfilesCollection().findOne({ userId }, {
    projection: { userId: 1, isPrivate: 1, isBanned: 1, privacy: 1, presenceVisibility: 1, connectedAccounts: 1 },
  });
  if (!profile || !(await visible(profile, viewerId))) return { items: [] };
  const enabled = rows.filter(g => g.enabled && profile.connectedAccounts?.some(a =>
    a.provider === g.provider && a.externalId === g.externalId));
  const errors: string[] = [];
  const items = (await Promise.all(enabled.map(async g => {
    try { return await sharedSample(g); }
    catch { errors.push(g.provider); return null; }
  }))).filter(Boolean);
  const gameStatus = desktop || manual;
  if (gameStatus && !items.some(item => (item as {kind: string}).kind === 'steam')) items.push(JSON.parse(gameStatus));
  return { items, ...(viewerId === userId ? {
    enabled: enabled.map(g => g.provider), errors, manual: manual ? JSON.parse(manual) : null,
  } : {}) };
}
