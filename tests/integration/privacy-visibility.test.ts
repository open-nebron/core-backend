import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'node:crypto';
import { ObjectId, type Db, type MongoClient } from 'mongodb';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import * as mongoDb from '../../src/db/mongo.js';
import { jwksService } from '../../src/auth/jwks.js';
import { getOrCreateTestAuthKeys, createMockAccessToken } from '../mocks/jwt.mock.js';

describe('Content Visibility Filtering (B2-2)', () => {
  let app: FastifyInstance;
  let client: MongoClient;
  let db: Db;
  let dbName: string;

  const userPrivate = crypto.randomUUID();
  const userFollower = crypto.randomUUID();
  const userStranger = crypto.randomUUID();
  const userAdmin = crypto.randomUUID();

  let tokenPrivate: string;
  let tokenFollower: string;
  let tokenStranger: string;
  let tokenAdmin: string;

  let privatePostId: string;
  let privateReelId: string;

  beforeAll(async () => {
    await mongoDb.closeMongo();
    dbName = `test_b2_2_visibility_${crypto.randomUUID().replace(/-/g, '')}`;
    const conn = await mongoDb.connectMongo(`mongodb://localhost:27017/${dbName}`);
    client = conn.client;
    db = conn.db;

    const { jwks } = await getOrCreateTestAuthKeys();
    jwksService.setLocalJwks(jwks);

    tokenPrivate = await createMockAccessToken({ sub: userPrivate, email: 'priv@nebron.io' });
    tokenFollower = await createMockAccessToken({ sub: userFollower, email: 'foll@nebron.io' });
    tokenStranger = await createMockAccessToken({ sub: userStranger, email: 'stranger@nebron.io' });
    tokenAdmin = await createMockAccessToken({ sub: userAdmin, email: 'admin@nebron.io' });

    const now = new Date();
    const base = {
      dateOfBirth: null,
      language: 'en',
      theme: 'system' as const,
      privacy: mongoDb.DEFAULT_PRIVACY,
      avatarKey: null,
      bannerKey: null,
      followerCount: 1,
      followingCount: 2,
      postCount: 1,
      verified: false,
      verifiedAt: null,
      verifiedBy: null,
      verificationCategory: null,
      createdAt: now,
      updatedAt: now,
    };

    await db.collection('profiles').insertMany([
      {
        ...base,
        userId: userPrivate,
        username: 'secret_alice',
        name: 'Secret Alice',
        bio: 'Top secret bio',
        about: 'Top secret about',
        isPrivate: true,
      },
      {
        ...base,
        userId: userFollower,
        username: 'friend_bob',
        name: 'Friend Bob',
        bio: null,
        about: null,
        isPrivate: false,
      },
      {
        ...base,
        userId: userStranger,
        username: 'stranger_carol',
        name: 'Stranger Carol',
        bio: null,
        about: null,
        isPrivate: false,
      },
      {
        ...base,
        userId: userAdmin,
        username: 'mod_admin',
        name: 'Admin',
        bio: null,
        about: null,
        isPrivate: false,
        isAdmin: true,
      },
    ]);

    // userFollower follows userPrivate
    await db.collection('follows').insertOne({
      followerId: userFollower,
      followingId: userPrivate,
      createdAt: now,
    });

    // Seed a post by userPrivate with hashtag #secretphoto
    const postOid = new ObjectId();
    privatePostId = postOid.toString();
    await db.collection('posts').insertOne({
      _id: postOid,
      authorId: userPrivate,
      body: 'Private post #secretphoto',
      imageKey: null,
      imageUrl: null,
      mentions: [],
      hashtags: ['secretphoto'],
      likeCount: 100,
      commentCount: 0,
      saveCount: 0,
      shareCount: 0,
      deleted: false,
      createdAt: now,
      updatedAt: now,
    });

    // Existing like from userStranger before userPrivate went private
    await db.collection('post_likes').insertOne({
      postId: postOid,
      userId: userStranger,
      createdAt: now,
    });

    // Seed a reel by userPrivate
    const reelOid = new ObjectId();
    privateReelId = reelOid.toString();
    await db.collection('reels').insertOne({
      _id: reelOid,
      authorId: userPrivate,
      videoKey: 'reels/test.mp4',
      videoUrl: 'https://cdn.example.com/reels/test.mp4',
      thumbnailKey: null,
      thumbnailUrl: null,
      caption: 'Private reel',
      durationSeconds: 10,
      likeCount: 0,
      commentCount: 0,
      saveCount: 0,
      shareCount: 0,
      viewCount: 0,
      deleted: false,
      createdAt: now,
      updatedAt: now,
    });

    // Seed an active story by userPrivate
    await db.collection('stories').insertOne({
      _id: new ObjectId(),
      authorId: userPrivate,
      mediaKey: 'stories/test.jpg',
      mediaUrl: 'https://cdn.example.com/stories/test.jpg',
      mediaType: 'image',
      caption: 'Private story',
      viewerIds: [],
      viewCount: 0,
      expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1000),
      createdAt: now,
    });

    app = await buildApp();
  });

  afterAll(async () => {
    if (app) await app.close();
    if (db) await db.dropDatabase();
    if (client) await client.close();
  });

  describe('Profile visibility', () => {
    it('non-follower on GET /users/:userId gets limited fields without bio/about/postCount/createdAt', async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/users/${userPrivate}`,
        headers: { authorization: `Bearer ${tokenStranger}` },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.userId).toBe(userPrivate);
      expect(body.username).toBe('secret_alice');
      expect(body.isPrivate).toBe(true);
      expect(body.followerCount).toBe(1);
      expect(body.followingCount).toBe(2);
      expect(body.isFollowingTarget).toBe(false);
      expect(body.bio).toBeUndefined();
      expect(body.about).toBeUndefined();
      expect(body.postCount).toBeUndefined();
      expect(body.createdAt).toBeUndefined();
    });

    it('non-follower on GET /users/by-username/:username gets limited fields', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/users/by-username/secret_alice',
        headers: { authorization: `Bearer ${tokenStranger}` },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.isPrivate).toBe(true);
      expect(body.bio).toBeUndefined();
      expect(body.about).toBeUndefined();
      expect(body.createdAt).toBeUndefined();
    });

    it('follower on GET /users/:userId gets full profile fields', async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/users/${userPrivate}`,
        headers: { authorization: `Bearer ${tokenFollower}` },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.isPrivate).toBe(true);
      expect(body.bio).toBe('Top secret bio');
      expect(body.about).toBe('Top secret about');
      expect(body.postCount).toBe(1);
      expect(typeof body.createdAt).toBe('string');
    });

    it('self on GET /users/:userId gets full profile fields', async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/users/${userPrivate}`,
        headers: { authorization: `Bearer ${tokenPrivate}` },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().bio).toBe('Top secret bio');
    });
  });

  describe('Content visibility (403 private_account)', () => {
    it('GET /users/:userId/posts returns 403 private_account with X-Private-Account header', async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/users/${userPrivate}/posts`,
        headers: { authorization: `Bearer ${tokenStranger}` },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('private_account');
      expect(res.headers['x-private-account']).toBe('1');
    });

    it('GET /users/:userId/reels returns 403 private_account for non-follower', async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/users/${userPrivate}/reels`,
        headers: { authorization: `Bearer ${tokenStranger}` },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('private_account');
    });

    it('GET /stories/:userId returns 403 private_account for non-follower', async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/stories/${userPrivate}`,
        headers: { authorization: `Bearer ${tokenStranger}` },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('private_account');
    });

    it('GET /posts/:id returns 403 private_account for non-follower', async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/posts/${privatePostId}`,
        headers: { authorization: `Bearer ${tokenStranger}` },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('private_account');
    });

    it('GET /reels/:id returns 403 private_account for non-follower', async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/reels/${privateReelId}`,
        headers: { authorization: `Bearer ${tokenStranger}` },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('private_account');
    });

    it('GET /posts/:id/comments returns 403 private_account for non-follower', async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/posts/${privatePostId}/comments`,
        headers: { authorization: `Bearer ${tokenStranger}` },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('private_account');
    });

    it('GET /users/:userId/followers returns 403 private_account for non-follower', async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/users/${userPrivate}/followers`,
        headers: { authorization: `Bearer ${tokenStranger}` },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('private_account');
    });

    it('GET /users/:userId/following returns 403 private_account for non-follower', async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/users/${userPrivate}/following`,
        headers: { authorization: `Bearer ${tokenStranger}` },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('private_account');
    });

    it('GET /stories home bar excludes private accounts viewer does not follow', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/stories',
        headers: { authorization: `Bearer ${tokenStranger}` },
      });
      expect(res.statusCode).toBe(200);
      const userIds = res.json().groups.map((g: { userId: string }) => g.userId);
      expect(userIds).not.toContain(userPrivate);
    });
  });

  describe('Follower access & immediate revoke on unfollow', () => {
    it('follower can view posts, reels, stories, post detail, comments, followers, following', async () => {
      const [postsRes, reelsRes, storiesRes, postRes, commentsRes, followersRes, followingRes] =
        await Promise.all([
          app.inject({ method: 'GET', url: `/users/${userPrivate}/posts`, headers: { authorization: `Bearer ${tokenFollower}` } }),
          app.inject({ method: 'GET', url: `/users/${userPrivate}/reels`, headers: { authorization: `Bearer ${tokenFollower}` } }),
          app.inject({ method: 'GET', url: `/stories/${userPrivate}`, headers: { authorization: `Bearer ${tokenFollower}` } }),
          app.inject({ method: 'GET', url: `/posts/${privatePostId}`, headers: { authorization: `Bearer ${tokenFollower}` } }),
          app.inject({ method: 'GET', url: `/posts/${privatePostId}/comments`, headers: { authorization: `Bearer ${tokenFollower}` } }),
          app.inject({ method: 'GET', url: `/users/${userPrivate}/followers`, headers: { authorization: `Bearer ${tokenFollower}` } }),
          app.inject({ method: 'GET', url: `/users/${userPrivate}/following`, headers: { authorization: `Bearer ${tokenFollower}` } }),
        ]);

      expect(postsRes.statusCode).toBe(200);
      expect(postsRes.json()).toHaveLength(1);
      expect(reelsRes.statusCode).toBe(200);
      expect(reelsRes.json().items).toHaveLength(1);
      expect(storiesRes.statusCode).toBe(200);
      expect(storiesRes.json().stories).toHaveLength(1);
      expect(postRes.statusCode).toBe(200);
      expect(commentsRes.statusCode).toBe(200);
      expect(followersRes.statusCode).toBe(200);
      expect(followingRes.statusCode).toBe(200);
    });

    it('immediately revokes access after unfollow on sequential request', async () => {
      const unfollowRes = await app.inject({
        method: 'DELETE',
        url: `/users/${userPrivate}/follow`,
        headers: { authorization: `Bearer ${tokenFollower}` },
      });
      expect(unfollowRes.statusCode).toBe(204);

      const afterRes = await app.inject({
        method: 'GET',
        url: `/users/${userPrivate}/posts`,
        headers: { authorization: `Bearer ${tokenFollower}` },
      });
      expect(afterRes.statusCode).toBe(403);
      expect(afterRes.json().error.code).toBe('private_account');

      // Re-restore follow for remaining tests
      await db.collection('follows').insertOne({
        followerId: userFollower,
        followingId: userPrivate,
        createdAt: new Date(),
      });
    });
  });

  describe('Interaction blocking & pre-existing likes', () => {
    it('non-follower cannot like, save, or share a private post -> 403', async () => {
      const [likeRes, saveRes, shareRes] = await Promise.all([
        app.inject({ method: 'POST', url: `/posts/${privatePostId}/like`, headers: { authorization: `Bearer ${tokenStranger}` } }),
        app.inject({ method: 'POST', url: `/posts/${privatePostId}/save`, headers: { authorization: `Bearer ${tokenStranger}` } }),
        app.inject({
          method: 'POST',
          url: '/share',
          headers: { authorization: `Bearer ${tokenStranger}` },
          payload: { contentType: 'post', contentId: privatePostId },
        }),
      ]);

      expect(likeRes.statusCode).toBe(403);
      expect(likeRes.json().error.code).toBe('private_account');
      expect(saveRes.statusCode).toBe(403);
      expect(saveRes.json().error.code).toBe('private_account');
      expect(shareRes.statusCode).toBe(403);
      expect(shareRes.json().error.code).toBe('private_account');
    });

    it('non-follower cannot comment on a private post -> 403', async () => {
      const res = await app.inject({
        method: 'POST',
        url: `/posts/${privatePostId}/comments`,
        headers: { authorization: `Bearer ${tokenStranger}` },
        payload: { body: 'Cannot comment here' },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('private_account');
    });

    it('existing likes from before user went private remain intact', async () => {
      const count = await db.collection('post_likes').countDocuments({
        postId: new ObjectId(privatePostId),
        userId: userStranger,
      });
      expect(count).toBe(1);
    });
  });

  describe('Search, Hashtags, Trending, and Admin override', () => {
    it('GET /users/search includes private accounts with isPrivate: true flag', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/users/search?q=secret_alice',
        headers: { authorization: `Bearer ${tokenStranger}` },
      });
      expect(res.statusCode).toBe(200);
      const users = res.json().users;
      expect(users).toHaveLength(1);
      expect(users[0].isPrivate).toBe(true);
    });

    it('GET /explore/trending excludes private accounts content', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/explore/trending',
        headers: { authorization: `Bearer ${tokenFollower}` },
      });
      expect(res.statusCode).toBe(200);
      const postIds = (res.json().items || []).map((p: { id: string }) => p.id);
      expect(postIds).not.toContain(privatePostId);
    });

    it('GET /hashtags/:tag/posts excludes private post for non-follower and includes for follower', async () => {
      const strangerRes = await app.inject({
        method: 'GET',
        url: '/hashtags/secretphoto/posts',
        headers: { authorization: `Bearer ${tokenStranger}` },
      });
      expect(strangerRes.statusCode).toBe(200);
      expect(strangerRes.json().data.map((p: { id: string }) => p.id)).not.toContain(privatePostId);

      const followerRes = await app.inject({
        method: 'GET',
        url: '/hashtags/secretphoto/posts',
        headers: { authorization: `Bearer ${tokenFollower}` },
      });
      expect(followerRes.statusCode).toBe(200);
      expect(followerRes.json().data.map((p: { id: string }) => p.id)).toContain(privatePostId);
    });

    it('admin user bypasses privacy and can view private profile and posts', async () => {
      const [profRes, postsRes] = await Promise.all([
        app.inject({ method: 'GET', url: `/users/${userPrivate}`, headers: { authorization: `Bearer ${tokenAdmin}` } }),
        app.inject({ method: 'GET', url: `/users/${userPrivate}/posts`, headers: { authorization: `Bearer ${tokenAdmin}` } }),
      ]);
      expect(profRes.statusCode).toBe(200);
      expect(profRes.json().bio).toBe('Top secret bio');
      expect(postsRes.statusCode).toBe(200);
      expect(postsRes.json()).toHaveLength(1);
    });
  });
});
