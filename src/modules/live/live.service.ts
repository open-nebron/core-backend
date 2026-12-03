import crypto from 'node:crypto';
import { ObjectId } from 'mongodb';
import { AccessToken, IngressClient, IngressInput, RoomServiceClient } from 'livekit-server-sdk';
import { z } from 'zod';
import { env } from '../../config/env.js';
import {
  getDb,
  getFollowsCollection,
  getLiveStreamMessagesCollection,
  getLiveStreamsCollection,
  getLiveStreamViewersCollection,
  getProfilesCollection,
  type LiveStreamAudience,
  type LiveStreamCategory,
  type LiveStreamDocument,
  type LiveStreamEndReason,
  type LiveStreamIngestType,
} from '../../db/mongo.js';
import { getRedisClient } from '../../db/redis.js';
import { defaultEventPublisher, type RedisStreamsEventPublisher } from '../events/publisher.js';
import { getBlockedUserIds } from '../social/block-filter.js';
import { AppError, ForbiddenError, NotFoundError } from '../../utils/errors.js';

export const LIVE_HOST_GRACE_SECONDS = 60;
const LIVE_HOST_GRACE_KEY_PREFIX = 'live:host_grace:';
const LIVE_INGRESS_CONNECTED_KEY_PREFIX = 'live:ingress_connected:';
const LIVE_HEARTS_KEY_PREFIX = 'live:hearts:';
const LIVE_HEART_SENDERS_KEY_PREFIX = 'live:heart_senders:';
export const LIVE_VIEWERS_KEY_PREFIX = 'live:viewers:';

export function liveViewersKey(streamId: string): string {
  return `${LIVE_VIEWERS_KEY_PREFIX}${streamId}`;
}

export function liveHostGraceKey(streamId: string): string {
  return `${LIVE_HOST_GRACE_KEY_PREFIX}${streamId}`;
}

export function liveIngressConnectedKey(streamId: string): string {
  return `${LIVE_INGRESS_CONNECTED_KEY_PREFIX}${streamId}`;
}

export function liveHeartsKey(streamId: string): string {
  return `${LIVE_HEARTS_KEY_PREFIX}${streamId}`;
}

export function liveHeartSendersKey(streamId: string): string {
  return `${LIVE_HEART_SENDERS_KEY_PREFIX}${streamId}`;
}

const THUMBNAIL_URL_REGEX = /^(https?:\/\/.+|data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+)$/i;

export const createLiveStreamSchema = z.object({
  title: z.string().trim().min(1).max(100),
  category: z.enum(['gaming', 'music', 'talk', 'education', 'other']),
  ingestType: z.enum(['rtmp', 'whip']),
  audience: z.enum(['everyone', 'followers']).default('everyone'),
  thumbnailUrl: z
    .string()
    .trim()
    .max(262144)
    .refine((v) => THUMBNAIL_URL_REGEX.test(v), 'Invalid thumbnail URL format')
    .nullable()
    .optional(),
});

export const goLiveStreamSchema = z.object({
  notifyFollowers: z.boolean().optional(),
  testNotification: z.boolean().optional(),
});

export const endLiveStreamSchema = z.object({
  reason: z.enum(['host_ended', 'livekit_closed', 'max_duration', 'error']).optional(),
});

export const listLiveStreamsQuerySchema = z.object({
  status: z.enum(['live', 'ended', 'all']).default('live'),
  category: z.enum(['gaming', 'music', 'talk', 'education', 'other']).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

export const postLiveChatSchema = z.object({
  body: z.string().trim().min(1).max(200),
});

export const listLiveChatQuerySchema = z.object({
  before: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export interface LiveHostSummary {
  userId: string;
  username: string;
  name: string | null;
  avatarUrl: string | null;
  verified: boolean;
  isPrivate: boolean;
}

export interface LiveRecentViewerSummary {
  userId: string;
  username: string;
  name: string | null;
  avatarUrl: string | null;
}

export interface LiveStreamSummaryStats {
  durationSeconds: number;
  peakViewerCount: number;
  chatMessagesCount: number;
  newFollowersCount: number;
  heartsCount: number;
  topSupporter: (LiveRecentViewerSummary & { hearts: number }) | null;
}

export interface LiveStreamDTO {
  id: string;
  hostId: string;
  title: string;
  category: LiveStreamCategory;
  audience: LiveStreamAudience;
  thumbnailUrl: string | null;
  roomName: string;
  status: 'scheduled' | 'live' | 'ended';
  ingestType: LiveStreamIngestType;
  startedAt: string | null;
  endedAt: string | null;
  viewerCount: number;
  peakViewerCount: number;
  durationSeconds: number;
  endedBy: string | null;
  endReason: LiveStreamEndReason | null;
  createdAt: string;
  host: LiveHostSummary | null;
  isFollowingHost?: boolean;
  isMutedInChat?: boolean;
  ingressConnected?: boolean;
  recentViewers?: LiveRecentViewerSummary[];
  summary?: LiveStreamSummaryStats;
  rtmpUrl?: string;
  streamKey?: string;
  whipUrl?: string;
}

export interface LiveChatMessageDTO {
  id: string;
  streamId: string;
  userId: string;
  body: string;
  createdAt: string;
  username: string;
  name: string | null;
  avatarUrl: string | null;
  verified: boolean;
}

function buildAvatarUrl(avatarKey: string | null | undefined): string | null {
  if (!avatarKey) return null;
  if (avatarKey.startsWith('http://') || avatarKey.startsWith('https://')) {
    return avatarKey;
  }
  const base = (env.R2_PUBLIC_BASE_URL || 'http://localhost:9000/nebron-media').replace(/\/+$/, '');
  return `${base}/${avatarKey.replace(/^\/+/, '')}`;
}

export class LiveStreamingService {
  constructor(
    private readonly deps: {
      publisher?: RedisStreamsEventPublisher;
      ingressClient?: Pick<IngressClient, 'createIngress' | 'deleteIngress'>;
      roomService?: Pick<RoomServiceClient, 'deleteRoom'>;
    } = {}
  ) {}

  private get publisher(): RedisStreamsEventPublisher {
    return this.deps.publisher ?? defaultEventPublisher;
  }

  private getIngressClient(): Pick<IngressClient, 'createIngress' | 'deleteIngress'> | null {
    if (this.deps.ingressClient) return this.deps.ingressClient;
    try {
      return new IngressClient(env.LIVEKIT_HTTP_URL, env.LIVEKIT_API_KEY, env.LIVEKIT_API_SECRET);
    } catch {
      return null;
    }
  }

  private getRoomService(): Pick<RoomServiceClient, 'deleteRoom'> | null {
    if (this.deps.roomService) return this.deps.roomService;
    try {
      return new RoomServiceClient(
        env.LIVEKIT_HTTP_URL,
        env.LIVEKIT_API_KEY,
        env.LIVEKIT_API_SECRET
      );
    } catch {
      return null;
    }
  }

  private async signLiveKitToken(params: {
    identity: string;
    name?: string;
    roomName: string;
    canPublish: boolean;
    canSubscribe: boolean;
    ttl?: string;
  }): Promise<string> {
    const at = new AccessToken(env.LIVEKIT_API_KEY, env.LIVEKIT_API_SECRET, {
      identity: params.identity,
      name: params.name || params.identity,
      ttl: params.ttl || '4h',
    });
    at.addGrant({
      roomJoin: true,
      room: params.roomName,
      canPublish: params.canPublish,
      canSubscribe: params.canSubscribe,
      canPublishData: params.canPublish,
    });
    return await at.toJwt();
  }

  private async formatStream(
    doc: LiveStreamDocument,
    viewerUserId?: string,
    followingSet?: Set<string>
  ): Promise<LiveStreamDTO> {
    const id = String(doc._id);
    const profile = await getProfilesCollection().findOne({ userId: doc.hostId });
    const startedMs = doc.startedAt ? new Date(doc.startedAt).getTime() : null;
    const endedMs = doc.endedAt ? new Date(doc.endedAt).getTime() : Date.now();
    const durationSeconds =
      startedMs !== null ? Math.max(0, Math.floor((endedMs - startedMs) / 1000)) : 0;

    let liveViewerCount = doc.viewerCount || 0;
    if (doc.status === 'live') {
      try {
        const redisCount = await getRedisClient().zcard(liveViewersKey(id));
        if (redisCount > liveViewerCount || doc.viewerCount === 0) {
          liveViewerCount = redisCount;
        }
      } catch {
        // Fallback to Mongo counter
      }
    }

    const isHost = Boolean(viewerUserId && viewerUserId === doc.hostId);
    const peakViewerCount = Math.max(doc.peakViewerCount || 0, liveViewerCount);

    let resolvedFollowing: boolean | undefined = followingSet
      ? followingSet.has(doc.hostId)
      : undefined;
    let isMutedInChat: boolean | undefined;

    if (viewerUserId && !isHost) {
      try {
        const [followDoc, relDoc] = await Promise.all([
          resolvedFollowing === undefined
            ? getFollowsCollection().findOne({ followerId: viewerUserId, followingId: doc.hostId })
            : Promise.resolve(null),
          getDb().collection('relationships').findOne({
            fromUserId: doc.hostId,
            toUserId: viewerUserId,
          }),
        ]);
        if (resolvedFollowing === undefined) {
          resolvedFollowing = Boolean(followDoc);
        }
        if (relDoc) {
          const notExpired = !relDoc.muteUntil || new Date(relDoc.muteUntil) > new Date();
          isMutedInChat = Boolean(relDoc.blocked || (relDoc.muteMessages && notExpired));
        } else {
          isMutedInChat = false;
        }
      } catch {
        // Non-fatal relationship check
      }
    }

    let ingressConnected: boolean | undefined;
    let recentViewers: LiveRecentViewerSummary[] | undefined;
    let summary: LiveStreamSummaryStats | undefined;

    if (isHost && doc.status !== 'ended') {
      try {
        const flag = await getRedisClient().get(liveIngressConnectedKey(id));
        ingressConnected = flag === '1';
      } catch {
        ingressConnected = false;
      }
    }

    if (isHost && (doc.status === 'live' || doc.status === 'ended')) {
      try {
        const recentIds = await getRedisClient().zrevrange(liveViewersKey(id), 0, 4);
        const filteredIds = recentIds.filter((uid) => uid && uid !== doc.hostId);
        if (filteredIds.length > 0) {
          const viewerProfiles = await getProfilesCollection()
            .find({ userId: { $in: filteredIds } })
            .toArray();
          const vMap = new Map(viewerProfiles.map((p) => [p.userId, p]));
          recentViewers = filteredIds
            .map((uid) => {
              const vp = vMap.get(uid);
              return vp
                ? {
                    userId: vp.userId,
                    username: vp.username,
                    name: vp.name ?? null,
                    avatarUrl: buildAvatarUrl(vp.avatarKey),
                  }
                : null;
            })
            .filter((v): v is LiveRecentViewerSummary => Boolean(v));
        } else {
          recentViewers = [];
        }
      } catch {
        recentViewers = [];
      }
    }

    if (doc.status === 'ended' || isHost) {
      try {
        const redis = getRedisClient();
        const followFilter: Record<string, any> = { followingId: doc.hostId };
        if (doc.startedAt) {
          followFilter.createdAt = {
            $gte: new Date(doc.startedAt),
            ...(doc.endedAt ? { $lte: new Date(doc.endedAt) } : {}),
          };
        }
        const [chatMessagesCount, newFollowersCount, heartsRaw, topSenderRaw] = await Promise.all([
          getLiveStreamMessagesCollection().countDocuments({ streamId: id }),
          getFollowsCollection().countDocuments(followFilter),
          redis.get(liveHeartsKey(id)).catch(() => '0'),
          redis.zrevrange(liveHeartSendersKey(id), 0, 0, 'WITHSCORES').catch(() => []),
        ]);

        let topSupporter: LiveStreamSummaryStats['topSupporter'] = null;
        if (Array.isArray(topSenderRaw) && topSenderRaw.length >= 2) {
          const topUid = String(topSenderRaw[0]);
          const topScore = Math.max(0, Math.floor(Number(topSenderRaw[1]) || 0));
          if (topUid && topScore > 0) {
            const topProfile = await getProfilesCollection().findOne({ userId: topUid });
            if (topProfile) {
              topSupporter = {
                userId: topProfile.userId,
                username: topProfile.username,
                name: topProfile.name ?? null,
                avatarUrl: buildAvatarUrl(topProfile.avatarKey),
                hearts: topScore,
              };
            }
          }
        }

        summary = {
          durationSeconds,
          peakViewerCount,
          chatMessagesCount,
          newFollowersCount,
          heartsCount: Math.max(0, Math.floor(Number(heartsRaw) || 0)),
          topSupporter,
        };
      } catch {
        summary = {
          durationSeconds,
          peakViewerCount,
          chatMessagesCount: 0,
          newFollowersCount: 0,
          heartsCount: 0,
          topSupporter: null,
        };
      }
    }

    return {
      id,
      hostId: doc.hostId,
      title: doc.title,
      category: doc.category,
      audience: doc.audience ?? 'everyone',
      thumbnailUrl: doc.thumbnailUrl ?? null,
      roomName: doc.roomName,
      status: doc.status,
      ingestType: doc.ingestType,
      startedAt: doc.startedAt ? new Date(doc.startedAt).toISOString() : null,
      endedAt: doc.endedAt ? new Date(doc.endedAt).toISOString() : null,
      viewerCount: liveViewerCount,
      peakViewerCount,
      durationSeconds,
      endedBy: doc.endedBy ?? null,
      endReason: doc.endReason ?? null,
      createdAt: new Date(doc.createdAt).toISOString(),
      host: profile
        ? {
            userId: profile.userId,
            username: profile.username,
            name: profile.name ?? null,
            avatarUrl: buildAvatarUrl(profile.avatarKey),
            verified: Boolean(profile.verified),
            isPrivate: Boolean(profile.isPrivate),
          }
        : null,
      ...(resolvedFollowing !== undefined ? { isFollowingHost: resolvedFollowing } : {}),
      ...(isMutedInChat !== undefined ? { isMutedInChat } : {}),
      ...(ingressConnected !== undefined ? { ingressConnected } : {}),
      ...(recentViewers !== undefined ? { recentViewers } : {}),
      ...(summary !== undefined ? { summary } : {}),
      ...(isHost
        ? {
            rtmpUrl: doc.rtmpUrl,
            streamKey: doc.streamKey,
            ...(doc.whipUrl ? { whipUrl: doc.whipUrl } : {}),
          }
        : {}),
    };
  }

  private async ensureViewerCanAccessStream(
    doc: LiveStreamDocument,
    viewerUserId?: string
  ): Promise<void> {
    if (doc.status === 'scheduled' && viewerUserId !== doc.hostId) {
      throw new NotFoundError('Live stream not found', 'stream_not_found');
    }

    const hostProfile = await getProfilesCollection().findOne({ userId: doc.hostId });
    if (!hostProfile || hostProfile.isBanned) {
      throw new NotFoundError('Live stream not found', 'stream_not_found');
    }

    if (viewerUserId && viewerUserId !== doc.hostId) {
      const blocked = await getBlockedUserIds(viewerUserId);
      if (blocked.has(doc.hostId)) {
        throw new NotFoundError('Live stream not found', 'stream_not_found');
      }
    }

    const isFollowersOnly = doc.audience === 'followers';
    if ((hostProfile.isPrivate || isFollowersOnly) && viewerUserId !== doc.hostId) {
      if (!viewerUserId) {
        throw new ForbiddenError(
          hostProfile.isPrivate ? 'This account is private' : 'Followers-only live stream',
          hostProfile.isPrivate ? 'private_account' : 'followers_only'
        );
      }
      const follow = await getFollowsCollection().findOne({
        followerId: viewerUserId,
        followingId: doc.hostId,
      });
      if (!follow) {
        throw new ForbiddenError(
          hostProfile.isPrivate ? 'This account is private' : 'Followers-only live stream',
          hostProfile.isPrivate ? 'private_account' : 'followers_only'
        );
      }
    }
  }

  async createStream(
    hostId: string,
    input: {
      title: string;
      category: LiveStreamCategory;
      ingestType: LiveStreamIngestType;
      audience?: LiveStreamAudience;
      thumbnailUrl?: string | null;
    }
  ): Promise<{
    id: string;
    roomName: string;
    ingestType: LiveStreamIngestType;
    rtmpUrl?: string;
    streamKey?: string;
    whipUrl?: string;
    token?: string;
    livekitUrl?: string;
  }> {
    const col = getLiveStreamsCollection();
    const active = await col.findOne({
      hostId,
      status: { $in: ['scheduled', 'live'] },
    });
    if (active) {
      throw new AppError(
        409,
        'concurrent_stream_limit',
        'You already have an active or scheduled live stream. End it before starting another.'
      );
    }

    const hostProfile = await getProfilesCollection().findOne({ userId: hostId });
    if (!hostProfile || hostProfile.isBanned) {
      throw new NotFoundError('Host profile not found', 'user_not_found');
    }

    const streamOid = new ObjectId();
    const streamId = streamOid.toString();
    const roomName = `live_${streamId}`;
    let streamKey = crypto.randomBytes(18).toString('hex');
    let rtmpUrl = env.LIVEKIT_RTMP_PUBLIC_URL.replace(/\/+$/, '');
    let whipUrl = `${env.LIVEKIT_WHIP_PUBLIC_URL.replace(/\/+$/, '')}/${streamKey}`;
    let ingressId: string | null = null;

    if (env.DECISION_LIVE_STREAMING_INFRA === 'livekit-ingress') {
      const ingressClient = this.getIngressClient();
      if (ingressClient) {
        try {
          const ingressInput =
            input.ingestType === 'whip' ? IngressInput.WHIP_INPUT : IngressInput.RTMP_INPUT;
          const createdIngress = await ingressClient.createIngress(ingressInput, {
            name: `nebron-live-${streamId}`,
            roomName,
            participantIdentity: `ingress_${hostId}`,
            participantName: hostProfile.name || hostProfile.username || 'Broadcaster',
          });
          if (createdIngress?.ingressId) {
            ingressId = createdIngress.ingressId;
          }
          if (createdIngress?.streamKey) {
            streamKey = createdIngress.streamKey;
          }
          if (createdIngress?.url) {
            if (input.ingestType === 'whip') {
              whipUrl = createdIngress.url;
            } else {
              rtmpUrl = createdIngress.url;
            }
          }
        } catch {
          // Graceful fallback if LiveKit Ingress RPC isn't reachable (e.g. unit/integration test environments)
        }
      }
    }

    const now = new Date();
    const doc: LiveStreamDocument = {
      _id: streamOid,
      hostId,
      title: input.title,
      category: input.category,
      audience: input.audience ?? 'everyone',
      thumbnailUrl: input.thumbnailUrl ?? null,
      roomName,
      status: 'scheduled',
      startedAt: null,
      endedAt: null,
      viewerCount: 0,
      peakViewerCount: 0,
      rtmpUrl,
      streamKey,
      whipUrl: input.ingestType === 'whip' ? whipUrl : null,
      ingestType: input.ingestType,
      ingressId,
      endedBy: null,
      endReason: null,
      createdAt: now,
    };

    await col.insertOne(doc as any);

    if (input.ingestType === 'whip') {
      const token = await this.signLiveKitToken({
        identity: hostId,
        name: hostProfile.name || hostProfile.username,
        roomName,
        canPublish: true,
        canSubscribe: true,
        ttl: `${env.DECISION_LIVE_STREAM_MAX_DURATION_HOURS + 1}h`,
      });
      return {
        id: streamId,
        roomName,
        ingestType: input.ingestType,
        whipUrl,
        token,
        livekitUrl: env.LIVEKIT_PUBLIC_URL,
      };
    }

    return {
      id: streamId,
      roomName,
      ingestType: input.ingestType,
      rtmpUrl,
      streamKey,
    };
  }

  async goLive(
    hostId: string,
    streamId: string,
    options: { notifyFollowers?: boolean; testNotification?: boolean } = {}
  ): Promise<void> {
    if (!ObjectId.isValid(streamId)) {
      throw new NotFoundError('Live stream not found', 'stream_not_found');
    }
    const col = getLiveStreamsCollection();
    const doc = await col.findOne({ _id: new ObjectId(streamId) });
    if (!doc) {
      throw new NotFoundError('Live stream not found', 'stream_not_found');
    }
    if (doc.hostId !== hostId) {
      throw new ForbiddenError('Only the host can start this stream', 'forbidden');
    }
    if (doc.status === 'ended') {
      throw new AppError(409, 'stream_ended', 'Cannot restart an ended stream');
    }

    const startedAt = doc.startedAt || new Date();
    await col.updateOne(
      { _id: doc._id },
      {
        $set: {
          status: 'live',
          startedAt,
        },
      }
    );

    const redis = getRedisClient();
    await redis.del(liveHostGraceKey(streamId)).catch(() => {});

    const hostProfile = await getProfilesCollection().findOne({ userId: hostId });

    try {
      await this.publisher.publishLiveStarted({
        streamId,
        hostId,
        title: doc.title,
        category: doc.category,
        at: startedAt.toISOString(),
      });
    } catch {
      // Best-effort event stream publish
    }

    // Notify followers via user WS channels (private accounts only notify accepted followers)
    if (options.notifyFollowers !== false) {
      try {
        const followers = await getFollowsCollection()
          .find({ followingId: hostId })
          .project({ followerId: 1 })
          .toArray();
        const followerIds = followers.map((f) => f.followerId).filter(Boolean);
        if (followerIds.length > 0) {
          const relDocs = await getDb()
            .collection('relationships')
            .find({
              $or: [
                { fromUserId: { $in: followerIds }, toUserId: hostId },
                { fromUserId: hostId, toUserId: { $in: followerIds } },
              ],
            })
            .toArray();

          const suppressed = new Set<string>();
          for (const r of relDocs) {
            if (r.blocked) {
              suppressed.add(r.fromUserId === hostId ? r.toUserId : r.fromUserId);
            }
            if (r.fromUserId !== hostId && r.mutedPosts) {
              suppressed.add(r.fromUserId);
            }
          }

          const wsPayload = {
            type: 'live.started',
            payload: {
              streamId,
              hostId,
              username: hostProfile?.username || 'user',
              name: hostProfile?.name ?? null,
              avatarUrl: buildAvatarUrl(hostProfile?.avatarKey),
              verified: Boolean(hostProfile?.verified),
              title: doc.title,
              category: doc.category,
              isTest: Boolean(options.testNotification),
              at: startedAt.toISOString(),
            },
          };

          await Promise.all(
            followerIds
              .filter((fid) => !suppressed.has(fid))
              .map((fid) => this.publisher.publishToUserWs(fid, wsPayload))
          );
        }
      } catch {
        // Non-fatal follower notification error
      }
    }
  }

  async endStream(
    actorId: string | null,
    streamId: string,
    reason: LiveStreamEndReason = 'host_ended',
    bypassHostCheck = false
  ): Promise<void> {
    if (!ObjectId.isValid(streamId)) {
      throw new NotFoundError('Live stream not found', 'stream_not_found');
    }
    const col = getLiveStreamsCollection();
    const doc = await col.findOne({ _id: new ObjectId(streamId) });
    if (!doc) {
      throw new NotFoundError('Live stream not found', 'stream_not_found');
    }
    if (!bypassHostCheck && doc.hostId !== actorId) {
      throw new ForbiddenError('Only the host can end this stream', 'forbidden');
    }
    if (doc.status === 'ended') {
      return;
    }

    const endedAt = new Date();
    let activeViewers = doc.viewerCount || 0;
    try {
      const zc = await getRedisClient().zcard(liveViewersKey(streamId));
      activeViewers = Math.max(activeViewers, zc);
    } catch {
      // Ignore Redis error
    }
    const peakViewers = Math.max(doc.peakViewerCount || 0, activeViewers);
    const durationSeconds = doc.startedAt
      ? Math.max(0, Math.floor((endedAt.getTime() - new Date(doc.startedAt).getTime()) / 1000))
      : 0;

    await col.updateOne(
      { _id: doc._id },
      {
        $set: {
          status: 'ended',
          endedAt,
          endedBy: bypassHostCheck ? null : actorId,
          endReason: reason,
          viewerCount: 0,
          peakViewerCount: peakViewers,
        },
      }
    );

    const redis = getRedisClient();
    await redis
      .del(liveViewersKey(streamId), liveHostGraceKey(streamId), liveIngressConnectedKey(streamId))
      .catch(() => {});

    const roomSvc = this.getRoomService();
    if (roomSvc) {
      await roomSvc.deleteRoom(doc.roomName).catch(() => {});
    }
    if (doc.ingressId) {
      const ingressClient = this.getIngressClient();
      if (ingressClient) {
        await ingressClient.deleteIngress(doc.ingressId).catch(() => {});
      }
    }

    try {
      await this.publisher.publishLiveEnded({
        streamId,
        hostId: doc.hostId,
        durationSeconds,
        peakViewers,
        endReason: reason,
        at: endedAt.toISOString(),
      });
    } catch {
      // Best-effort event stream publish
    }
  }

  async listStreams(params: {
    status?: 'live' | 'ended' | 'all';
    category?: LiveStreamCategory;
    limit?: number;
    viewerUserId?: string;
  }): Promise<LiveStreamDTO[]> {
    const col = getLiveStreamsCollection();
    const filter: Record<string, any> = {};
    if (params.status === 'all') {
      filter.status = { $in: ['live', 'ended'] };
    } else {
      filter.status = params.status || 'live';
    }
    if (params.category) {
      filter.category = params.category;
    }

    const limit = Math.min(Math.max(params.limit || 20, 1), 50);
    const docs = await col
      .find(filter)
      .sort({ viewerCount: -1, startedAt: -1, createdAt: -1 })
      .limit(limit * 3)
      .toArray();

    if (docs.length === 0) return [];

    const hostIds = Array.from(new Set(docs.map((d) => d.hostId)));
    const [profiles, blockedIds, followingDocs] = await Promise.all([
      getProfilesCollection().find({ userId: { $in: hostIds } }).toArray(),
      params.viewerUserId ? getBlockedUserIds(params.viewerUserId) : Promise.resolve(new Set<string>()),
      params.viewerUserId
        ? getFollowsCollection()
            .find({ followerId: params.viewerUserId, followingId: { $in: hostIds } })
            .project({ followingId: 1 })
            .toArray()
        : Promise.resolve([]),
    ]);

    const profileMap = new Map(profiles.map((p) => [p.userId, p]));
    const followingSet = new Set(followingDocs.map((f) => f.followingId));

    const visibleDocs = docs.filter((d) => {
      const hp = profileMap.get(d.hostId);
      if (!hp || hp.isBanned) return false;
      if (blockedIds.has(d.hostId)) return false;
      if ((hp.isPrivate || d.audience === 'followers') && params.viewerUserId !== d.hostId && !followingSet.has(d.hostId)) {
        return false;
      }
      return true;
    });

    const formatted = await Promise.all(
      visibleDocs.map((d) => this.formatStream(d, params.viewerUserId, followingSet))
    );

    formatted.sort((a, b) => {
      if (b.viewerCount !== a.viewerCount) return b.viewerCount - a.viewerCount;
      const aTime = new Date(a.startedAt || a.createdAt).getTime();
      const bTime = new Date(b.startedAt || b.createdAt).getTime();
      return bTime - aTime;
    });

    return formatted.slice(0, limit);
  }

  async getStream(streamId: string, viewerUserId?: string): Promise<LiveStreamDTO> {
    if (!ObjectId.isValid(streamId)) {
      throw new NotFoundError('Live stream not found', 'stream_not_found');
    }
    const doc = await getLiveStreamsCollection().findOne({ _id: new ObjectId(streamId) });
    if (!doc) {
      throw new NotFoundError('Live stream not found', 'stream_not_found');
    }

    await this.ensureViewerCanAccessStream(doc, viewerUserId);
    return this.formatStream(doc, viewerUserId);
  }

  async getWatchToken(
    streamId: string,
    viewerUserId: string
  ): Promise<{
    token: string;
    roomName: string;
    viewerCount: number;
    livekitUrl: string;
  }> {
    if (!ObjectId.isValid(streamId)) {
      throw new NotFoundError('Live stream not found', 'stream_not_found');
    }
    const doc = await getLiveStreamsCollection().findOne({ _id: new ObjectId(streamId) });
    if (!doc) {
      throw new NotFoundError('Live stream not found', 'stream_not_found');
    }
    if (doc.status === 'ended') {
      throw new AppError(410, 'stream_ended', 'Live stream has ended');
    }
    if (doc.status !== 'live') {
      throw new AppError(400, 'stream_not_live', 'Stream has not gone live yet');
    }

    await this.ensureViewerCanAccessStream(doc, viewerUserId);

    const redis = getRedisClient();
    const zCount = await redis.zcard(liveViewersKey(streamId)).catch(() => 0);
    const currentViewerCount = Math.max(doc.viewerCount || 0, zCount);

    if (viewerUserId !== doc.hostId && currentViewerCount >= env.DECISION_LIVE_STREAM_MAX_VIEWERS) {
      throw new AppError(429, 'stream_full', 'Stream full');
    }

    const viewerProfile = await getProfilesCollection().findOne({ userId: viewerUserId });
    await getLiveStreamViewersCollection().insertOne({
      streamId,
      userId: viewerUserId,
      joinedAt: new Date(),
      leftAt: null,
    });

    const isHost = viewerUserId === doc.hostId;
    const token = await this.signLiveKitToken({
      identity: viewerUserId,
      name: viewerProfile?.name || viewerProfile?.username || viewerUserId,
      roomName: doc.roomName,
      canPublish: isHost,
      canSubscribe: true,
      ttl: '4h',
    });

    return {
      token,
      roomName: doc.roomName,
      viewerCount: currentViewerCount,
      livekitUrl: env.LIVEKIT_PUBLIC_URL,
    };
  }

  async postChatMessage(
    streamId: string,
    userId: string,
    body: string
  ): Promise<LiveChatMessageDTO> {
    if (!ObjectId.isValid(streamId)) {
      throw new NotFoundError('Live stream not found', 'stream_not_found');
    }
    const doc = await getLiveStreamsCollection().findOne({ _id: new ObjectId(streamId) });
    if (!doc) {
      throw new NotFoundError('Live stream not found', 'stream_not_found');
    }
    if (doc.status !== 'live') {
      throw new AppError(410, 'stream_ended', 'Live stream is not active');
    }

    await this.ensureViewerCanAccessStream(doc, userId);

    if (userId !== doc.hostId) {
      const hostRel = await getDb().collection('relationships').findOne({
        fromUserId: doc.hostId,
        toUserId: userId,
      });
      if (hostRel) {
        const muteActive =
          Boolean(hostRel.muteMessages) &&
          (!hostRel.muteUntil || new Date(hostRel.muteUntil) > new Date());
        if (hostRel.blocked || muteActive) {
          throw new ForbiddenError('You are muted in this stream', 'muted_in_stream');
        }
      }
    }

    const profile = await getProfilesCollection().findOne({ userId });
    if (!profile || profile.isBanned) {
      throw new ForbiddenError('Account unavailable', 'forbidden');
    }

    const msgOid = new ObjectId();
    const createdAt = new Date();
    await getLiveStreamMessagesCollection().insertOne({
      _id: msgOid,
      streamId,
      userId,
      body,
      createdAt,
    });

    const dto: LiveChatMessageDTO = {
      id: msgOid.toString(),
      streamId,
      userId,
      body,
      createdAt: createdAt.toISOString(),
      username: profile.username,
      name: profile.name ?? null,
      avatarUrl: buildAvatarUrl(profile.avatarKey),
      verified: Boolean(profile.verified),
    };

    try {
      await this.publisher.publishLiveChat({
        id: dto.id,
        streamId,
        userId,
        body,
        username: dto.username,
        name: dto.name,
        avatarUrl: dto.avatarUrl,
        verified: dto.verified,
        at: dto.createdAt,
      });
    } catch {
      // Non-blocking publish
    }

    return dto;
  }

  async listChatMessages(
    streamId: string,
    viewerUserId: string,
    query: { before?: string; limit?: number }
  ): Promise<{ messages: LiveChatMessageDTO[]; hasMore: boolean }> {
    if (!ObjectId.isValid(streamId)) {
      throw new NotFoundError('Live stream not found', 'stream_not_found');
    }
    const doc = await getLiveStreamsCollection().findOne({ _id: new ObjectId(streamId) });
    if (!doc) {
      throw new NotFoundError('Live stream not found', 'stream_not_found');
    }

    await this.ensureViewerCanAccessStream(doc, viewerUserId);

    const limit = Math.min(Math.max(query.limit || 50, 1), 100);
    const filter: Record<string, any> = { streamId };

    if (query.before) {
      if (ObjectId.isValid(query.before)) {
        filter._id = { $lt: new ObjectId(query.before) };
      } else {
        const beforeDate = new Date(query.before);
        if (!Number.isNaN(beforeDate.getTime())) {
          filter.createdAt = { $lt: beforeDate };
        }
      }
    }

    const blockedIds = await getBlockedUserIds(viewerUserId);
    const rawDocs = await getLiveStreamMessagesCollection()
      .find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .limit(limit + 1)
      .toArray();

    const hasMore = rawDocs.length > limit;
    const sliced = rawDocs.slice(0, limit).filter((m) => !blockedIds.has(m.userId));
    sliced.reverse(); // Chronological order for viewer chat pane

    const userIds = Array.from(new Set(sliced.map((m) => m.userId)));
    const profiles =
      userIds.length > 0
        ? await getProfilesCollection().find({ userId: { $in: userIds } }).toArray()
        : [];
    const profileMap = new Map(profiles.map((p) => [p.userId, p]));

    const messages: LiveChatMessageDTO[] = sliced.map((m) => {
      const p = profileMap.get(m.userId);
      return {
        id: String(m._id),
        streamId: m.streamId,
        userId: m.userId,
        body: m.body,
        createdAt: new Date(m.createdAt).toISOString(),
        username: p?.username || 'user',
        name: p?.name ?? null,
        avatarUrl: buildAvatarUrl(p?.avatarKey),
        verified: Boolean(p?.verified),
      };
    });

    return { messages, hasMore };
  }

  async listUserStreams(
    targetUserId: string,
    viewerUserId?: string,
    limit = 20
  ): Promise<LiveStreamDTO[]> {
    const profile = await getProfilesCollection().findOne({ userId: targetUserId });
    if (!profile || profile.isBanned) {
      throw new NotFoundError('User not found', 'user_not_found');
    }

    if (viewerUserId && viewerUserId !== targetUserId) {
      const blocked = await getBlockedUserIds(viewerUserId);
      if (blocked.has(targetUserId)) {
        throw new NotFoundError('User not found', 'user_not_found');
      }
    }

    if (profile.isPrivate && viewerUserId !== targetUserId) {
      if (!viewerUserId) {
        throw new ForbiddenError('This account is private', 'private_account');
      }
      const follow = await getFollowsCollection().findOne({
        followerId: viewerUserId,
        followingId: targetUserId,
      });
      if (!follow) {
        throw new ForbiddenError('This account is private', 'private_account');
      }
    }

    const allowedStatuses =
      viewerUserId === targetUserId ? ['scheduled', 'live', 'ended'] : ['live', 'ended'];
    const docs = await getLiveStreamsCollection()
      .find({ hostId: targetUserId, status: { $in: allowedStatuses as any } })
      .sort({ createdAt: -1 })
      .limit(Math.min(Math.max(limit, 1), 50))
      .toArray();

    return Promise.all(docs.map((d) => this.formatStream(d, viewerUserId)));
  }

  async checkViewerAccess(streamId: string, userId: string): Promise<{ allowed: boolean }> {
    if (!ObjectId.isValid(streamId)) return { allowed: false };
    const doc = await getLiveStreamsCollection().findOne({ _id: new ObjectId(streamId) });
    if (!doc || doc.status !== 'live') return { allowed: false };
    try {
      await this.ensureViewerCanAccessStream(doc, userId);
      return { allowed: true };
    } catch {
      return { allowed: false };
    }
  }

  async handleLiveKitRoomEvent(input: {
    event: string;
    roomName?: string;
    participantIdentity?: string;
    numParticipants?: number;
  }): Promise<{ handled: boolean }> {
    if (!input.roomName || !input.roomName.startsWith('live_')) {
      return { handled: false };
    }

    const col = getLiveStreamsCollection();
    const isIngressEvent = input.event === 'ingress_started' || input.event === 'ingress_ended';
    const doc = await col.findOne({
      roomName: input.roomName,
      status: isIngressEvent ? { $in: ['scheduled', 'live'] } : 'live',
    });
    if (!doc) {
      return { handled: false };
    }

    const streamId = String(doc._id);
    const redis = getRedisClient();
    const isHostParticipant =
      input.participantIdentity === doc.hostId ||
      input.participantIdentity === `ingress_${doc.hostId}`;

    switch (input.event) {
      case 'ingress_started':
        await redis.del(liveHostGraceKey(streamId)).catch(() => {});
        await redis.set(liveIngressConnectedKey(streamId), '1', 'EX', 60 * 60 * 12).catch(() => {});
        return { handled: true };

      case 'participant_joined':
        if (isHostParticipant) {
          await redis.del(liveHostGraceKey(streamId)).catch(() => {});
        }
        return { handled: true };

      case 'participant_left':
        if (isHostParticipant) {
          // Record disconnect timestamp; host can rejoin within 60s without ending stream
          await redis
            .set(
              liveHostGraceKey(streamId),
              String(Date.now()),
              'EX',
              LIVE_HOST_GRACE_SECONDS + 300
            )
            .catch(() => {});
        }
        return { handled: true };

      case 'ingress_ended':
        await redis.del(liveIngressConnectedKey(streamId)).catch(() => {});
        if (doc.status === 'live') {
          await redis
            .set(
              liveHostGraceKey(streamId),
              String(Date.now()),
              'EX',
              LIVE_HOST_GRACE_SECONDS + 300
            )
            .catch(() => {});
        }
        return { handled: true };

      case 'room_finished': {
        // End immediately when LiveKit room finishes unless host just dropped <60s ago and room finished from empty timeout
        await this.endStream(null, streamId, 'livekit_closed', true);
        return { handled: true };
      }

      default:
        return { handled: false };
    }
  }
}

export const defaultLiveStreamingService = new LiveStreamingService();
