import crypto from 'node:crypto';
import * as jose from 'jose';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import fastify, { type FastifyInstance } from 'fastify';
import type { Db, MongoClient } from 'mongodb';
import { ObjectId } from 'mongodb';
import { buildLiveRoutes } from '../../src/modules/live/live.routes.js';
import { analyticsRoutes } from '../../src/modules/analytics/analytics.routes.js';
import { searchRoutes } from '../../src/modules/search/index.js';
import {
  liveHostGraceKey,
  liveViewersKey,
  LiveStreamingService,
} from '../../src/modules/live/live.service.js';
import { enforceLiveStreamLimits, syncLiveViewerCounts } from '../../src/jobs/live-streams.js';
import { jwksService } from '../../src/auth/jwks.js';
import { env } from '../../src/config/env.js';
import { fastifyErrorHandler } from '../../src/utils/errors.js';
import * as mongoDb from '../../src/db/mongo.js';
import * as redisDb from '../../src/db/redis.js';
import { getOrCreateTestAuthKeys, createMockAccessToken } from '../mocks/jwt.mock.js';

describe('Live Streaming (V6-6)', () => {
  let app: FastifyInstance;
  let client: MongoClient;
  let db: Db;
  let dbName: string;
  let service: LiveStreamingService;
  const deletedRooms: string[] = [];

  const hostPublic = crypto.randomUUID();
  const hostPrivate = crypto.randomUUID();
  const viewerFollower = crypto.randomUUID();
  const viewerStranger = crypto.randomUUID();
  const viewerBlocked = crypto.randomUUID();

  let tokenHostPublic: string;
  let tokenHostPrivate: string;
  let tokenFollower: string;
  let tokenStranger: string;
  let tokenBlocked: string;

  beforeAll(async () => {
    await mongoDb.closeMongo();
    dbName = `test_v6_6_live_${crypto.randomUUID().replace(/-/g, '')}`;
    const conn = await mongoDb.connectMongo(`mongodb://localhost:27017/${dbName}`);
    client = conn.client;
    db = conn.db;

    await redisDb.getRedisClient().ping();
    const { jwks } = await getOrCreateTestAuthKeys();
    jwksService.setLocalJwks(jwks);

    tokenHostPublic = await createMockAccessToken({ sub: hostPublic, email: 'host1@nebron.io' });
    tokenHostPrivate = await createMockAccessToken({ sub: hostPrivate, email: 'host2@nebron.io' });
    tokenFollower = await createMockAccessToken({ sub: viewerFollower, email: 'f@nebron.io' });
    tokenStranger = await createMockAccessToken({ sub: viewerStranger, email: 's@nebron.io' });
    tokenBlocked = await createMockAccessToken({ sub: viewerBlocked, email: 'b@nebron.io' });

    const now = new Date();
    const baseProfile = {
      dateOfBirth: null,
      about: null,
      bio: null,
      language: 'en',
      theme: 'system' as const,
      avatarKey: null,
      bannerKey: null,
      createdAt: now,
      updatedAt: now,
    };

    await mongoDb.getProfilesCollection().insertMany([
      {
        ...baseProfile,
        userId: hostPublic,
        username: 'pub_host',
        name: 'Public Host',
        verified: true,
        isPrivate: false,
        enableCreatorStudio: true,
      },
      {
        ...baseProfile,
        userId: hostPrivate,
        username: 'priv_host',
        name: 'Private Host',
        verified: false,
        isPrivate: true,
      },
      { ...baseProfile, userId: viewerFollower, username: 'follower_u', name: 'Follower' },
      { ...baseProfile, userId: viewerStranger, username: 'stranger_u', name: 'Stranger' },
      { ...baseProfile, userId: viewerBlocked, username: 'blocked_u', name: 'Blocked' },
    ] as any);

    await mongoDb.getFollowsCollection().insertMany([
      { followerId: viewerFollower, followingId: hostPublic, createdAt: now },
      { followerId: viewerFollower, followingId: hostPrivate, createdAt: now },
    ] as any);

    await db.collection('relationships').insertOne({
      fromUserId: hostPublic,
      toUserId: viewerBlocked,
      blocked: true,
      createdAt: now,
      updatedAt: now,
    });

    service = new LiveStreamingService({
      ingressClient: {
        createIngress: async () => ({
          ingressId: `ing_${crypto.randomUUID().slice(0, 8)}`,
          streamKey: 'sk_live_test_1234',
          url: 'rtmp://localhost:1935/live',
        } as any),
        deleteIngress: async () => ({} as any),
      },
      roomService: {
        deleteRoom: async (room: string) => {
          deletedRooms.push(room);
        },
      },
    });

    app = fastify();
    app.setErrorHandler(fastifyErrorHandler);
    await app.register(buildLiveRoutes(service));
    await app.register(analyticsRoutes);
    await app.register(searchRoutes);
    await app.ready();
  });

  beforeEach(async () => {
    deletedRooms.length = 0;
    const redis = redisDb.getRedisClient();
    const keys = await redis.keys('ratelimit:live*');
    if (keys.length > 0) await redis.del(...keys);
  });

  afterAll(async () => {
    await app.close();
    await db.dropDatabase();
    await mongoDb.closeMongo();
    await client.close().catch(() => {});
  });

  it('1. Stream lifecycle: create (RTMP) -> go-live -> end, plus follower WS notification', async () => {
    const sub = redisDb.getRedisClient().duplicate();
    const receivedNotifications: any[] = [];
    await sub.subscribe(`ws:user:${viewerFollower}`, `ws:user:${viewerBlocked}`);
    sub.on('message', (ch, msg) => {
      receivedNotifications.push({ ch, data: JSON.parse(msg) });
    });

    const createRes = await app.inject({
      method: 'POST',
      url: '/live/streams',
      headers: { Authorization: `Bearer ${tokenHostPublic}` },
      payload: { title: 'Coding Stream', category: 'education', ingestType: 'rtmp' },
    });
    expect(createRes.statusCode).toBe(201);
    const created = createRes.json();
    expect(created.id).toBeTruthy();
    expect(created.roomName).toBe(`live_${created.id}`);
    expect(created.rtmpUrl).toBe('rtmp://localhost:1935/live');
    expect(created.streamKey).toBe('sk_live_test_1234');

    // Non-host cannot go-live
    const forbiddenGo = await app.inject({
      method: 'POST',
      url: `/live/streams/${created.id}/go-live`,
      headers: { Authorization: `Bearer ${tokenFollower}` },
    });
    expect(forbiddenGo.statusCode).toBe(403);

    // Host goes live
    const goRes = await app.inject({
      method: 'POST',
      url: `/live/streams/${created.id}/go-live`,
      headers: { Authorization: `Bearer ${tokenHostPublic}` },
    });
    expect(goRes.statusCode).toBe(204);

    await new Promise((r) => setTimeout(r, 60));
    expect(
      receivedNotifications.some(
        (n) =>
          n.ch === `ws:user:${viewerFollower}` &&
          n.data.type === 'live.started' &&
          n.data.payload.streamId === created.id
      )
    ).toBe(true);
    expect(receivedNotifications.some((n) => n.ch === `ws:user:${viewerBlocked}`)).toBe(false);

    // Check Redis event published
    const events = await redisDb.getRedisClient().xrevrange('nebron.events', '+', '-', 'COUNT', 10);
    expect(events.some(([, f]) => f[1] === 'core.live.started' && f[3]?.includes(created.id))).toBe(
      true
    );

    // Host ends stream
    const endRes = await app.inject({
      method: 'POST',
      url: `/live/streams/${created.id}/end`,
      headers: { Authorization: `Bearer ${tokenHostPublic}` },
      payload: {},
    });
    expect(endRes.statusCode).toBe(204);
    expect(deletedRooms).toContain(created.roomName);

    const endEvents = await redisDb.getRedisClient().xrevrange('nebron.events', '+', '-', 'COUNT', 10);
    expect(endEvents.some(([, f]) => f[1] === 'core.live.ended' && f[3]?.includes(created.id))).toBe(
      true
    );

    await sub.quit();
  });

  it('2. Creates WHIP stream with publisher token and enforces 1 concurrent stream per host', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: '/live/streams',
      headers: { Authorization: `Bearer ${tokenHostPublic}` },
      payload: { title: 'Browser Cam Live', category: 'talk', ingestType: 'whip' },
    });
    expect(createRes.statusCode).toBe(201);
    const created = createRes.json();
    expect(created.ingestType).toBe('whip');
    expect(created.token).toBeTruthy();

    // Decode LiveKit token claims -> canPublish: true
    const claims = jose.decodeJwt(created.token) as any;
    expect(claims.video?.room).toBe(created.roomName);
    expect(claims.video?.canPublish).toBe(true);

    // Second concurrent stream rejected
    const secondRes = await app.inject({
      method: 'POST',
      url: '/live/streams',
      headers: { Authorization: `Bearer ${tokenHostPublic}` },
      payload: { title: 'Second Stream', category: 'gaming', ingestType: 'rtmp' },
    });
    expect(secondRes.statusCode).toBe(409);

    // Cleanup stream
    await service.endStream(hostPublic, created.id, 'host_ended');
  });

  it('3. Discovery respects isPrivate + blocked filter + viewerCount DESC sort and strips secret keys', async () => {
    const pubCreate = await app.inject({
      method: 'POST',
      url: '/live/streams',
      headers: { Authorization: `Bearer ${tokenHostPublic}` },
      payload: { title: 'Public Music', category: 'music', ingestType: 'rtmp' },
    });
    const privCreate = await app.inject({
      method: 'POST',
      url: '/live/streams',
      headers: { Authorization: `Bearer ${tokenHostPrivate}` },
      payload: { title: 'Secret Jam', category: 'music', ingestType: 'rtmp' },
    });
    const pubId = pubCreate.json().id;
    const privId = privCreate.json().id;

    await service.goLive(hostPublic, pubId);
    await service.goLive(hostPrivate, privId);

    // Give private stream higher viewerCount to test sorting when visible to follower
    await mongoDb.getLiveStreamsCollection().updateOne(
      { _id: new ObjectId(privId) },
      { $set: { viewerCount: 50 } }
    );
    await mongoDb.getLiveStreamsCollection().updateOne(
      { _id: new ObjectId(pubId) },
      { $set: { viewerCount: 10 } }
    );

    // Stranger sees ONLY public stream (verified badge included, no streamKey)
    const strangerList = await app.inject({
      method: 'GET',
      url: '/live/streams?status=live',
      headers: { Authorization: `Bearer ${tokenStranger}` },
    });
    expect(strangerList.statusCode).toBe(200);
    const sStreams = strangerList.json().streams;
    expect(sStreams.map((s: any) => s.id)).toContain(pubId);
    expect(sStreams.map((s: any) => s.id)).not.toContain(privId);
    const pubItem = sStreams.find((s: any) => s.id === pubId);
    expect(pubItem.streamKey).toBeUndefined();
    expect(pubItem.host.verified).toBe(true);

    // Stranger GET private stream directly -> 403
    const strangerPrivGet = await app.inject({
      method: 'GET',
      url: `/live/streams/${privId}`,
      headers: { Authorization: `Bearer ${tokenStranger}` },
    });
    expect(strangerPrivGet.statusCode).toBe(403);

    // Follower sees both sorted by viewerCount DESC
    const followerList = await app.inject({
      method: 'GET',
      url: '/live/streams?status=live',
      headers: { Authorization: `Bearer ${tokenFollower}` },
    });
    const fStreams = followerList.json().streams;
    expect(fStreams[0].id).toBe(privId);
    expect(fStreams[1].id).toBe(pubId);
    expect(fStreams[0].isFollowingHost).toBe(true);

    // Blocked user cannot see hostPublic's stream
    const blockedList = await app.inject({
      method: 'GET',
      url: '/live/streams?status=live',
      headers: { Authorization: `Bearer ${tokenBlocked}` },
    });
    expect(blockedList.json().streams.map((s: any) => s.id)).not.toContain(pubId);

    // Past user streams
    const userPast = await app.inject({
      method: 'GET',
      url: `/users/${hostPublic}/live-streams`,
      headers: { Authorization: `Bearer ${tokenFollower}` },
    });
    expect(userPast.statusCode).toBe(200);
    expect(userPast.json().streams.length).toBeGreaterThanOrEqual(2);

    await service.endStream(hostPublic, pubId, 'host_ended');
    await service.endStream(hostPrivate, privId, 'host_ended');
  });

  it('4. Watch token returns subscribe-only JWT and enforces DECISION_LIVE_STREAM_MAX_VIEWERS cap', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: '/live/streams',
      headers: { Authorization: `Bearer ${tokenHostPublic}` },
      payload: { title: 'Watch Cap Test', category: 'gaming', ingestType: 'rtmp' },
    });
    const streamId = createRes.json().id;
    await service.goLive(hostPublic, streamId);

    const watchRes = await app.inject({
      method: 'GET',
      url: `/live/streams/${streamId}/watch-token`,
      headers: { Authorization: `Bearer ${tokenFollower}` },
    });
    expect(watchRes.statusCode).toBe(200);
    const { token, roomName } = watchRes.json();
    const decoded = jose.decodeJwt(token) as any;
    expect(decoded.video?.room).toBe(roomName);
    expect(decoded.video?.canSubscribe).toBe(true);
    expect(decoded.video?.canPublish).toBe(false);

    // Simulate max viewers (10000) in DB + Redis
    const origMax = env.DECISION_LIVE_STREAM_MAX_VIEWERS;
    await mongoDb.getLiveStreamsCollection().updateOne(
      { _id: new ObjectId(streamId) },
      { $set: { viewerCount: origMax } }
    );

    const fullRes = await app.inject({
      method: 'GET',
      url: `/live/streams/${streamId}/watch-token`,
      headers: { Authorization: `Bearer ${tokenStranger}` },
    });
    expect(fullRes.statusCode).toBe(429);
    expect(fullRes.json().error.message).toBe('Stream full');

    await service.endStream(hostPublic, streamId, 'host_ended');
  });

  it('5. Chat supports POST, pagination, blocked filtering, and 30/min per user per stream rate limit', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: '/live/streams',
      headers: { Authorization: `Bearer ${tokenHostPublic}` },
      payload: { title: 'Chat Stream', category: 'talk', ingestType: 'rtmp' },
    });
    const streamId = createRes.json().id;
    await service.goLive(hostPublic, streamId);

    // Follower posts 3 messages
    for (let i = 1; i <= 3; i++) {
      const chatRes = await app.inject({
        method: 'POST',
        url: `/live/streams/${streamId}/chat`,
        headers: { Authorization: `Bearer ${tokenFollower}` },
        payload: { body: `Hello @pub_host #${i}` },
      });
      expect(chatRes.statusCode).toBe(201);
      expect(chatRes.json().message.username).toBe('follower_u');
    }

    // Stranger posts 1 message
    const sRes = await app.inject({
      method: 'POST',
      url: `/live/streams/${streamId}/chat`,
      headers: { Authorization: `Bearer ${tokenStranger}` },
      payload: { body: 'Stranger msg' },
    });
    expect(sRes.statusCode).toBe(201);

    // Paginated GET
    const page1 = await app.inject({
      method: 'GET',
      url: `/live/streams/${streamId}/chat?limit=2`,
      headers: { Authorization: `Bearer ${tokenHostPublic}` },
    });
    expect(page1.statusCode).toBe(200);
    expect(page1.json().hasMore).toBe(true);
    expect(page1.json().messages).toHaveLength(2);

    const beforeId = page1.json().messages[0].id;
    const page2 = await app.inject({
      method: 'GET',
      url: `/live/streams/${streamId}/chat?limit=2&before=${beforeId}`,
      headers: { Authorization: `Bearer ${tokenHostPublic}` },
    });
    expect(page2.statusCode).toBe(200);
    expect(page2.json().messages).toHaveLength(2);

    // Rate limit 30/min on stranger (already sent 1 -> send 29 more ok -> 31st hits 429)
    for (let i = 0; i < 29; i++) {
      const ok = await app.inject({
        method: 'POST',
        url: `/live/streams/${streamId}/chat`,
        headers: { Authorization: `Bearer ${tokenStranger}` },
        payload: { body: `Msg ${i}` },
      });
      expect(ok.statusCode).toBe(201);
    }

    const limited = await app.inject({
      method: 'POST',
      url: `/live/streams/${streamId}/chat`,
      headers: { Authorization: `Bearer ${tokenStranger}` },
      payload: { body: 'Too fast' },
    });
    expect(limited.statusCode).toBe(429);

    await service.endStream(hostPublic, streamId, 'host_ended');
  });

  it('6. Host reconnect grace (60s), viewer sync job, 8h max duration enforcement, and create rate limit (3/hr)', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: '/live/streams',
      headers: { Authorization: `Bearer ${tokenHostPublic}` },
      payload: { title: 'Resilience Test', category: 'other', ingestType: 'rtmp' },
    });
    const streamId = createRes.json().id;
    const roomName = createRes.json().roomName;
    await service.goLive(hostPublic, streamId);

    // Simulate 3 viewers in Redis ZSET -> syncLiveViewerCounts updates Mongo & emits event
    const redis = redisDb.getRedisClient();
    await redis.zadd(liveViewersKey(streamId), Date.now(), 'u1', Date.now(), 'u2', Date.now(), 'u3');
    const synced = await syncLiveViewerCounts();
    expect(synced).toBeGreaterThanOrEqual(1);
    const afterSync = await mongoDb.getLiveStreamsCollection().findOne({ _id: new ObjectId(streamId) });
    expect(afterSync?.viewerCount).toBe(3);
    expect(afterSync?.peakViewerCount).toBe(3);

    // Host disconnects -> grace key set; rejoin within 60s clears grace and stays live!
    await app.inject({
      method: 'POST',
      url: '/internal/live/webhook-room-event',
      headers: { 'x-internal-token': env.INTERNAL_TOKEN },
      payload: { event: 'participant_left', roomName, participantIdentity: hostPublic },
    });
    expect(await redis.get(liveHostGraceKey(streamId))).not.toBeNull();

    await app.inject({
      method: 'POST',
      url: '/internal/live/webhook-room-event',
      headers: { 'x-internal-token': env.INTERNAL_TOKEN },
      payload: { event: 'participant_joined', roomName, participantIdentity: hostPublic },
    });
    expect(await redis.get(liveHostGraceKey(streamId))).toBeNull();

    // Force grace expiration (>60s ago) -> limit job ends stream with reason='livekit_closed'
    await redis.set(liveHostGraceKey(streamId), String(Date.now() - 65_000), 'EX', 120);
    const limitRes = await enforceLiveStreamLimits(service);
    expect(limitRes.disconnectEnded).toBe(1);
    const endedDoc = await mongoDb.getLiveStreamsCollection().findOne({ _id: new ObjectId(streamId) });
    expect(endedDoc?.status).toBe('ended');
    expect(endedDoc?.endReason).toBe('livekit_closed');

    // Test 8h max duration cap
    const create2 = await app.inject({
      method: 'POST',
      url: '/live/streams',
      headers: { Authorization: `Bearer ${tokenHostPublic}` },
      payload: { title: 'Marathon Test', category: 'talk', ingestType: 'rtmp' },
    });
    const stream2 = create2.json().id;
    await service.goLive(hostPublic, stream2);
    await mongoDb.getLiveStreamsCollection().updateOne(
      { _id: new ObjectId(stream2) },
      { $set: { startedAt: new Date(Date.now() - 9 * 3600 * 1000) } }
    );
    const maxDurRes = await enforceLiveStreamLimits(service);
    expect(maxDurRes.maxDurationEnded).toBe(1);
    const ended2 = await mongoDb.getLiveStreamsCollection().findOne({ _id: new ObjectId(stream2) });
    expect(ended2?.endReason).toBe('max_duration');

    // Create 3 streams on tokenHostPrivate -> verify failed 409 attempts do NOT consume the 3/hr quota
    for (let i = 0; i < 3; i++) {
      const c = await app.inject({
        method: 'POST',
        url: '/live/streams',
        headers: { Authorization: `Bearer ${tokenHostPrivate}` },
        payload: { title: `Priv ${i}`, category: 'talk', ingestType: 'rtmp' },
      });
      expect(c.statusCode).toBe(201);
      if (i === 0) {
        const conflict = await app.inject({
          method: 'POST',
          url: '/live/streams',
          headers: { Authorization: `Bearer ${tokenHostPrivate}` },
          payload: { title: 'Concurrent conflict', category: 'talk', ingestType: 'rtmp' },
        });
        expect(conflict.statusCode).toBe(409);
      }
      await service.endStream(hostPrivate, c.json().id, 'host_ended');
    }
    const c4 = await app.inject({
      method: 'POST',
      url: '/live/streams',
      headers: { Authorization: `Bearer ${tokenHostPrivate}` },
      payload: { title: 'Rate limited', category: 'talk', ingestType: 'rtmp' },
    });
    expect(c4.statusCode).toBe(429);
    expect(Number(c4.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(c4.json().error.message).toContain('per hour');
  });

  it('7. Stage-1 polish: audience enforcement, OBS scheduled webhook, thumbnailUrl, and post-stream summary', async () => {
    const redis = redisDb.getRedisClient();
    await redis.del(`ratelimit:live_create:${hostPublic}`).catch(() => {});

    const sampleThumb = `data:image/jpeg;base64,${'A'.repeat(64000)}`;
    const createRes = await app.inject({
      method: 'POST',
      url: '/live/streams',
      headers: { Authorization: `Bearer ${tokenHostPublic}` },
      payload: {
        title: 'Followers Only Show',
        category: 'music',
        ingestType: 'rtmp',
        audience: 'followers',
        thumbnailUrl: sampleThumb,
      },
    });
    expect(createRes.statusCode).toBe(201);
    const { id: streamId, roomName } = createRes.json();

    // OBS connects before going live -> scheduled webhook updates ingressConnected for host
    const hookRes = await app.inject({
      method: 'POST',
      url: '/internal/live/webhook-room-event',
      headers: { 'x-internal-token': env.INTERNAL_TOKEN },
      payload: { event: 'ingress_started', roomName, participantIdentity: `ingress_${hostPublic}` },
    });
    expect(hookRes.statusCode).toBe(200);
    expect(hookRes.json().handled).toBe(true);

    const scheduledHostGet = await app.inject({
      method: 'GET',
      url: `/live/streams/${streamId}`,
      headers: { Authorization: `Bearer ${tokenHostPublic}` },
    });
    expect(scheduledHostGet.statusCode).toBe(200);
    const scheduledStream = scheduledHostGet.json().stream;
    expect(scheduledStream.ingressConnected).toBe(true);
    expect(scheduledStream.audience).toBe('followers');
    expect(scheduledStream.thumbnailUrl).toBe(sampleThumb);

    // Go live with notifyFollowers=false
    const goRes = await app.inject({
      method: 'POST',
      url: `/live/streams/${streamId}/go-live`,
      headers: { Authorization: `Bearer ${tokenHostPublic}` },
      payload: { notifyFollowers: false },
    });
    expect(goRes.statusCode).toBe(204);

    // Non-follower is blocked by audience='followers', follower can watch
    const strangerWatch = await app.inject({
      method: 'GET',
      url: `/live/streams/${streamId}/watch-token`,
      headers: { Authorization: `Bearer ${tokenStranger}` },
    });
    expect(strangerWatch.statusCode).toBe(403);
    expect(strangerWatch.json().error.code).toBe('followers_only');

    const followerWatch = await app.inject({
      method: 'GET',
      url: `/live/streams/${streamId}/watch-token`,
      headers: { Authorization: `Bearer ${tokenFollower}` },
    });
    expect(followerWatch.statusCode).toBe(200);

    // Chat + Redis hearts aggregate into summary
    await app.inject({
      method: 'POST',
      url: `/live/streams/${streamId}/chat`,
      headers: { Authorization: `Bearer ${tokenFollower}` },
      payload: { body: 'Awesome stream!' },
    });
    await redis.set(`live:hearts:${streamId}`, '12', 'EX', 300);
    await redis.zadd(`live:heart_senders:${streamId}`, 12, viewerFollower);

    // Host mutes follower in relationships -> follower sees isMutedInChat and cannot post chat
    await mongoDb.getDb().collection('relationships').updateOne(
      { fromUserId: hostPublic, toUserId: viewerFollower },
      {
        $set: {
          fromUserId: hostPublic,
          toUserId: viewerFollower,
          blocked: false,
          muteMessages: true,
          muteCalls: false,
          muteUntil: new Date(Date.now() + 10 * 60 * 1000),
        },
      },
      { upsert: true }
    );

    const mutedView = await app.inject({
      method: 'GET',
      url: `/live/streams/${streamId}`,
      headers: { Authorization: `Bearer ${tokenFollower}` },
    });
    expect(mutedView.statusCode).toBe(200);
    expect(mutedView.json().stream.isMutedInChat).toBe(true);
    expect(mutedView.json().stream.isFollowingHost).toBe(true);

    const mutedChatAttempt = await app.inject({
      method: 'POST',
      url: `/live/streams/${streamId}/chat`,
      headers: { Authorization: `Bearer ${tokenFollower}` },
      payload: { body: 'Should be rejected' },
    });
    expect(mutedChatAttempt.statusCode).toBe(403);
    expect(mutedChatAttempt.json().error.code).toBe('muted_in_stream');

    // Clear mute for clean teardown
    await mongoDb.getDb().collection('relationships').deleteOne({
      fromUserId: hostPublic,
      toUserId: viewerFollower,
    });

    const endRes = await app.inject({
      method: 'POST',
      url: `/live/streams/${streamId}/end`,
      headers: { Authorization: `Bearer ${tokenHostPublic}` },
      payload: {},
    });
    expect(endRes.statusCode).toBe(204);

    const postEndHostGet = await app.inject({
      method: 'GET',
      url: `/live/streams/${streamId}`,
      headers: { Authorization: `Bearer ${tokenHostPublic}` },
    });
    expect(postEndHostGet.statusCode).toBe(200);
    const summary = postEndHostGet.json().stream.summary;
    expect(summary).toBeDefined();
    expect(summary.chatMessagesCount).toBe(1);
    expect(summary.heartsCount).toBe(12);
    expect(summary.topSupporter?.userId).toBe(viewerFollower);
    expect(summary.topSupporter?.hearts).toBe(12);

    // Stage 3: creator live analytics & search?type=live coverage
    const creatorLiveStats = await app.inject({
      method: 'GET',
      url: '/analytics/me/live?period=30d',
      headers: { Authorization: `Bearer ${tokenHostPublic}` },
    });
    expect(creatorLiveStats.statusCode).toBe(200);
    const liveAnalyticsBody = creatorLiveStats.json();
    expect(liveAnalyticsBody.summary.totalStreams).toBeGreaterThanOrEqual(1);
    expect(liveAnalyticsBody.streams.some((s: any) => s.id === streamId)).toBe(true);

    // Start a temporary live stream to verify /search/social?type=live
    await redis.del(`ratelimit:live_create:${hostPublic}`).catch(() => {});
    const searchCreate = await app.inject({
      method: 'POST',
      url: '/live/streams',
      headers: { Authorization: `Bearer ${tokenHostPublic}` },
      payload: { title: 'UniqueStage3SearchQueryStream', category: 'talk', ingestType: 'rtmp' },
    });
    expect(searchCreate.statusCode).toBe(201);
    const searchStreamId = searchCreate.json().id;
    await app.inject({
      method: 'POST',
      url: `/live/streams/${searchStreamId}/go-live`,
      headers: { Authorization: `Bearer ${tokenHostPublic}` },
      payload: { notifyFollowers: false },
    });

    const searchLiveRes = await app.inject({
      method: 'GET',
      url: '/search/social?q=UniqueStage3Search&type=live',
      headers: { Authorization: `Bearer ${tokenFollower}` },
    });
    expect(searchLiveRes.statusCode).toBe(200);
    expect(searchLiveRes.json().items.some((i: any) => i.id === searchStreamId)).toBe(true);

    await service.endStream(hostPublic, searchStreamId, 'host_ended');
  });
});
