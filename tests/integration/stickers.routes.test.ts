import crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Db, MongoClient } from 'mongodb';
import { buildApp } from '../../src/app.js';
import { jwksService } from '../../src/auth/jwks.js';
import { env } from '../../src/config/env.js';
import * as mongoDb from '../../src/db/mongo.js';
import * as redisDb from '../../src/db/redis.js';
import * as r2Lib from '../../src/lib/r2.js';
import { getOrCreateTestAuthKeys, createMockAccessToken } from '../mocks/jwt.mock.js';

describe('Animated Stickers & Packs (V6-3)', () => {
  let app: FastifyInstance;
  let client: MongoClient;
  let db: Db;
  let dbName: string;

  const userA = crypto.randomUUID();
  const userB = crypto.randomUUID();
  const spaceAdmin = crypto.randomUUID();
  const spaceMember = crypto.randomUUID();
  const outsider = crypto.randomUUID();
  const spaceId = crypto.randomUUID();

  let tokenA: string;
  let tokenB: string;
  let tokenSpaceAdmin: string;
  let tokenSpaceMember: string;
  let tokenOutsider: string;

  const mockR2Objects = new Map<string, { contentLength: number; contentType: string }>();

  beforeAll(async () => {
    await mongoDb.closeMongo();
    dbName = `test_v6_3_stickers_${crypto.randomUUID().replace(/-/g, '')}`;
    const conn = await mongoDb.connectMongo(`mongodb://localhost:27017/${dbName}`);
    client = conn.client;
    db = conn.db;

    await redisDb.getRedisClient().ping();

    const { jwks } = await getOrCreateTestAuthKeys();
    jwksService.setLocalJwks(jwks);

    tokenA = await createMockAccessToken({ sub: userA, email: 'a@nebron.io' });
    tokenB = await createMockAccessToken({ sub: userB, email: 'b@nebron.io' });
    tokenSpaceAdmin = await createMockAccessToken({ sub: spaceAdmin, email: 'sadmin@nebron.io' });
    tokenSpaceMember = await createMockAccessToken({ sub: spaceMember, email: 'smember@nebron.io' });
    tokenOutsider = await createMockAccessToken({ sub: outsider, email: 'out@nebron.io' });

    vi.spyOn(r2Lib, 'headObject').mockImplementation(async (key: string) => {
      return mockR2Objects.get(key) ?? null;
    });

    app = await buildApp();
    await app.ready();
  });

  beforeEach(async () => {
    mockR2Objects.clear();
    const redis = redisDb.getRedisClient();
    const keys = await redis.keys('ratelimit:*');
    if (keys.length > 0) {
      await redis.del(...keys);
    }
    vi.spyOn(r2Lib, 'headObject').mockImplementation(async (key: string) => {
      return mockR2Objects.get(key) ?? null;
    });
    vi.spyOn(r2Lib, 'deleteObject').mockImplementation(async (key: string) => {
      mockR2Objects.delete(key);
    });
    vi.spyOn(r2Lib, 'copyObject').mockImplementation(async (src: string, dest: string) => {
      const entry = mockR2Objects.get(src);
      if (!entry) throw new Error(`Missing source key: ${src}`);
      mockR2Objects.set(dest, { ...entry });
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await app.close();
    await db.dropDatabase();
    await mongoDb.closeMongo();
    await client.close().catch(() => {});
  });

  it('1. Full pack creation flow (upload-url -> confirm) and listing personal packs', async () => {
    const slotRes = await app.inject({
      method: 'POST',
      url: '/sticker-packs/upload-url',
      headers: { Authorization: `Bearer ${tokenA}` },
      payload: { contentType: 'image/webp', contentLength: 65536 },
    });

    expect(slotRes.statusCode).toBe(200);
    const slot = slotRes.json();
    expect(slot.objectKey).toMatch(new RegExp(`^stickers/${userA}/.+\\.webp$`));
    expect(slot.maxBytes).toBe(1048576);

    mockR2Objects.set(slot.objectKey, { contentLength: 65536, contentType: 'image/webp' });

    const confirmRes = await app.inject({
      method: 'POST',
      url: '/sticker-packs/confirm',
      headers: { Authorization: `Bearer ${tokenA}` },
      payload: { name: 'Cute Cats', coverStickerKey: slot.objectKey },
    });

    expect(confirmRes.statusCode).toBe(201);
    const { pack } = confirmRes.json();
    expect(pack.name).toBe('Cute Cats');
    expect(pack.ownerType).toBe('user');
    expect(pack.isPublic).toBe(false);

    const listRes = await app.inject({
      method: 'GET',
      url: '/sticker-packs',
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json().packs.some((p: any) => p.id === pack.id)).toBe(true);
  });

  it('2. Sticker upload to pack (WebP, GIF, APNG, PNG) and retrieval via GET /sticker-packs/:id', async () => {
    const coverKey = `stickers/${userA}/cover1.png`;
    mockR2Objects.set(coverKey, { contentLength: 10000, contentType: 'image/png' });
    const packRes = await app.inject({
      method: 'POST',
      url: '/sticker-packs/confirm',
      headers: { Authorization: `Bearer ${tokenA}` },
      payload: { name: 'Anim Pack', coverStickerKey: coverKey },
    });
    const packId = packRes.json().pack.id;

    const gifSlotRes = await app.inject({
      method: 'POST',
      url: `/sticker-packs/${packId}/stickers/upload-url`,
      headers: { Authorization: `Bearer ${tokenA}` },
      payload: { contentType: 'image/gif', contentLength: 120000 },
    });
    expect(gifSlotRes.statusCode).toBe(200);
    const gifKey = gifSlotRes.json().objectKey;
    expect(gifKey).toMatch(new RegExp(`^stickers/${userA}/.+\\.gif$`));

    mockR2Objects.set(gifKey, { contentLength: 120000, contentType: 'image/gif' });

    const stickerRes = await app.inject({
      method: 'POST',
      url: `/sticker-packs/${packId}/stickers/confirm`,
      headers: { Authorization: `Bearer ${tokenA}` },
      payload: { name: 'dance1', fileKey: gifKey, width: 256, height: 256 },
    });
    expect(stickerRes.statusCode).toBe(201);
    const { sticker } = stickerRes.json();
    expect(sticker.format).toBe('gif');
    expect(sticker.name).toBe('dance1');
    expect(sticker.sizeBytes).toBe(120000);

    const getRes = await app.inject({
      method: 'GET',
      url: `/sticker-packs/${packId}`,
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    expect(getRes.statusCode).toBe(200);
    expect(getRes.json().stickers).toHaveLength(1);
    expect(getRes.json().stickers[0].id).toBe(sticker.id);
  });

  it('3. Enforces 1MB size limit and format whitelist on upload-url and confirm', async () => {
    const coverKey = `stickers/${userA}/cover-val.webp`;
    mockR2Objects.set(coverKey, { contentLength: 1024, contentType: 'image/webp' });
    const packRes = await app.inject({
      method: 'POST',
      url: '/sticker-packs/confirm',
      headers: { Authorization: `Bearer ${tokenA}` },
      payload: { name: 'Validation Pack', coverStickerKey: coverKey },
    });
    const packId = packRes.json().pack.id;

    // > 1MB rejected at upload-url
    const tooBigUpload = await app.inject({
      method: 'POST',
      url: `/sticker-packs/${packId}/stickers/upload-url`,
      headers: { Authorization: `Bearer ${tokenA}` },
      payload: { contentType: 'image/webp', contentLength: 1048577 },
    });
    expect(tooBigUpload.statusCode).toBe(400);

    // Unsupported format (jpeg / svg / mp4) rejected at upload-url
    const badFormat = await app.inject({
      method: 'POST',
      url: `/sticker-packs/${packId}/stickers/upload-url`,
      headers: { Authorization: `Bearer ${tokenA}` },
      payload: { contentType: 'image/jpeg', contentLength: 5000 },
    });
    expect(badFormat.statusCode).toBe(400);

    // Tampered R2 object > 1MB rejected on confirm
    const spoofSizeKey = `stickers/${userA}/spoofed.webp`;
    mockR2Objects.set(spoofSizeKey, { contentLength: 2_000_000, contentType: 'image/webp' });
    const badConfirmSize = await app.inject({
      method: 'POST',
      url: `/sticker-packs/${packId}/stickers/confirm`,
      headers: { Authorization: `Bearer ${tokenA}` },
      payload: { name: 'big', fileKey: spoofSizeKey, width: 512, height: 512 },
    });
    expect(badConfirmSize.statusCode).toBe(400);

    // Tampered R2 MIME (svg) rejected on confirm
    const spoofMimeKey = `stickers/${userA}/spoofed.png`;
    mockR2Objects.set(spoofMimeKey, { contentLength: 1000, contentType: 'image/svg+xml' });
    const badConfirmMime = await app.inject({
      method: 'POST',
      url: `/sticker-packs/${packId}/stickers/confirm`,
      headers: { Authorization: `Bearer ${tokenA}` },
      payload: { name: 'svgbad', fileKey: spoofMimeKey, width: 512, height: 512 },
    });
    expect(badConfirmMime.statusCode).toBe(400);
  });

  it('4. Delete sticker removes item and Delete pack cascades stickers + R2 objects', async () => {
    const deleteSpy = vi.spyOn(r2Lib, 'deleteObject').mockResolvedValue();
    const coverKey = `stickers/${userA}/cov-del.png`;
    const st1Key = `stickers/${userA}/st1.webp`;
    const st2Key = `stickers/${userA}/st2.apng`;
    mockR2Objects.set(coverKey, { contentLength: 2048, contentType: 'image/png' });
    mockR2Objects.set(st1Key, { contentLength: 4096, contentType: 'image/webp' });
    mockR2Objects.set(st2Key, { contentLength: 4096, contentType: 'image/apng' });

    const packRes = await app.inject({
      method: 'POST',
      url: '/sticker-packs/confirm',
      headers: { Authorization: `Bearer ${tokenA}` },
      payload: { name: 'Cascade Pack', coverStickerKey: coverKey },
    });
    const packId = packRes.json().pack.id;

    const s1 = await app.inject({
      method: 'POST',
      url: `/sticker-packs/${packId}/stickers/confirm`,
      headers: { Authorization: `Bearer ${tokenA}` },
      payload: { name: 's1', fileKey: st1Key, width: 128, height: 128 },
    });
    const s2 = await app.inject({
      method: 'POST',
      url: `/sticker-packs/${packId}/stickers/confirm`,
      headers: { Authorization: `Bearer ${tokenA}` },
      payload: { name: 's2', fileKey: st2Key, width: 128, height: 128 },
    });
    const s1Id = s1.json().sticker.id;
    const s2Id = s2.json().sticker.id;

    // Delete single sticker
    const delStickerRes = await app.inject({
      method: 'DELETE',
      url: `/sticker-packs/${packId}/stickers/${s1Id}`,
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    expect(delStickerRes.statusCode).toBe(204);
    expect(deleteSpy).toHaveBeenCalledWith(st1Key);

    // Delete entire pack -> cascades s2 + cover
    deleteSpy.mockClear();
    const delPackRes = await app.inject({
      method: 'DELETE',
      url: `/sticker-packs/${packId}`,
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    expect(delPackRes.statusCode).toBe(204);
    expect(deleteSpy).toHaveBeenCalledWith(coverKey);
    expect(deleteSpy).toHaveBeenCalledWith(st2Key);

    const remainingSticker = await mongoDb.getStickersCollection().findOne({ id: s2Id });
    expect(remainingSticker).toBeNull();
    const afterPack = await app.inject({
      method: 'GET',
      url: `/sticker-packs/${packId}`,
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    expect(afterPack.statusCode).toBe(404);
  });

  it('5. Enforces private pack access control and publish makes pack public', async () => {
    const coverKey = `stickers/${userA}/cov-priv.webp`;
    const itemKey = `stickers/${userA}/priv1.webp`;
    mockR2Objects.set(coverKey, { contentLength: 2048, contentType: 'image/webp' });
    mockR2Objects.set(itemKey, { contentLength: 4096, contentType: 'image/webp' });

    const packRes = await app.inject({
      method: 'POST',
      url: '/sticker-packs/confirm',
      headers: { Authorization: `Bearer ${tokenA}` },
      payload: { name: 'Private Pack', coverStickerKey: coverKey },
    });
    const packId = packRes.json().pack.id;

    const stRes = await app.inject({
      method: 'POST',
      url: `/sticker-packs/${packId}/stickers/confirm`,
      headers: { Authorization: `Bearer ${tokenA}` },
      payload: { name: 'secret', fileKey: itemKey, width: 256, height: 256 },
    });
    const stickerId = stRes.json().sticker.id;

    // User B cannot view private pack or resolve private sticker internally
    const getForbidden = await app.inject({
      method: 'GET',
      url: `/sticker-packs/${packId}`,
      headers: { Authorization: `Bearer ${tokenB}` },
    });
    expect(getForbidden.statusCode).toBe(403);

    const internalForbidden = await app.inject({
      method: 'GET',
      url: `/internal/stickers/${stickerId}?userId=${userB}`,
      headers: { 'x-internal-token': env.INTERNAL_TOKEN },
    });
    expect(internalForbidden.statusCode).toBe(403);

    // Publish pack
    const pubRes = await app.inject({
      method: 'POST',
      url: `/sticker-packs/${packId}/publish`,
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    expect(pubRes.statusCode).toBe(200);
    expect(pubRes.json().pack.isPublic).toBe(true);

    // Now User B can view pack & resolve sticker internally
    const getAllowed = await app.inject({
      method: 'GET',
      url: `/sticker-packs/${packId}`,
      headers: { Authorization: `Bearer ${tokenB}` },
    });
    expect(getAllowed.statusCode).toBe(200);

    const internalAllowed = await app.inject({
      method: 'GET',
      url: `/internal/stickers/${stickerId}?userId=${userB}&trackUsage=1`,
      headers: { 'x-internal-token': env.INTERNAL_TOKEN },
    });
    expect(internalAllowed.statusCode).toBe(200);
    expect(internalAllowed.json().sticker.id).toBe(stickerId);
  });

  it('6. Space packs require MANAGE_SPACE permission to create/manage and space membership to view', async () => {
    vi.stubGlobal('fetch', async (input: string | URL) => {
      const urlStr = String(input);
      if (urlStr.includes(`/permissions/${spaceAdmin}`)) {
        return new Response(
          JSON.stringify({ isMember: true, isOwner: false, permissions: String(1n << 3n) }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (urlStr.includes(`/permissions/${spaceMember}`)) {
        return new Response(
          JSON.stringify({ isMember: true, isOwner: false, permissions: String(1n << 0n) }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({ isMember: false, isOwner: false, permissions: '0' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    // Normal space member without MANAGE_SPACE cannot create upload-url for space pack
    const memberDenied = await app.inject({
      method: 'POST',
      url: '/sticker-packs/upload-url',
      headers: { Authorization: `Bearer ${tokenSpaceMember}` },
      payload: { contentType: 'image/webp', contentLength: 2048, spaceId },
    });
    expect(memberDenied.statusCode).toBe(403);

    // Space admin with MANAGE_SPACE can create space pack under stickers/{spaceId}/...
    const adminSlot = await app.inject({
      method: 'POST',
      url: '/sticker-packs/upload-url',
      headers: { Authorization: `Bearer ${tokenSpaceAdmin}` },
      payload: { contentType: 'image/webp', contentLength: 2048, spaceId },
    });
    expect(adminSlot.statusCode).toBe(200);
    const coverKey = adminSlot.json().objectKey;
    expect(coverKey).toMatch(new RegExp(`^stickers/${spaceId}/.+\\.webp$`));

    mockR2Objects.set(coverKey, { contentLength: 2048, contentType: 'image/webp' });
    const createRes = await app.inject({
      method: 'POST',
      url: '/sticker-packs/confirm',
      headers: { Authorization: `Bearer ${tokenSpaceAdmin}` },
      payload: { name: 'Space Pack', coverStickerKey: coverKey, ownerType: 'space', spaceId },
    });
    expect(createRes.statusCode).toBe(201);
    const packId = createRes.json().pack.id;

    // Regular member can view/list space packs, outsider gets 403
    const memberList = await app.inject({
      method: 'GET',
      url: `/sticker-packs?spaceId=${spaceId}`,
      headers: { Authorization: `Bearer ${tokenSpaceMember}` },
    });
    expect(memberList.statusCode).toBe(200);
    expect(memberList.json().packs).toHaveLength(1);

    const outsiderView = await app.inject({
      method: 'GET',
      url: `/sticker-packs/${packId}`,
      headers: { Authorization: `Bearer ${tokenOutsider}` },
    });
    expect(outsiderView.statusCode).toBe(403);
  });

  it('7. POST /sticker-packs creates a sticker pack directly by title without pre-uploading cover', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: '/sticker-packs',
      headers: { Authorization: `Bearer ${tokenA}` },
      payload: { title: 'Hello', isPublic: true },
    });
    expect(createRes.statusCode).toBe(201);
    const { pack } = createRes.json();
    expect(pack.name).toBe('Hello');
    expect(pack.isPublic).toBe(true);
    expect(pack.coverStickerUrl).toBe('');

    const listRes = await app.inject({
      method: 'GET',
      url: '/sticker-packs?includeStickers=1',
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json().packs.some((p: any) => p.id === pack.id && p.name === 'Hello')).toBe(true);

    const deleteRes = await app.inject({
      method: 'DELETE',
      url: `/sticker-packs/${pack.id}`,
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    expect(deleteRes.statusCode).toBe(204);
  });

  it('8. Advanced stickers: share links, save packs, favorites, copy to pack, search, and strict private-pack protection', async () => {
    const privKey = `stickers/${userA}/priv-only.webp`;
    const pubKey = `stickers/${userA}/pub-share.webp`;
    mockR2Objects.set(privKey, { contentLength: 2048, contentType: 'image/webp' });
    mockR2Objects.set(pubKey, { contentLength: 4096, contentType: 'image/webp' });

    // User A creates a Private Pack ("only self can use")
    const privPackRes = await app.inject({
      method: 'POST',
      url: '/sticker-packs',
      headers: { Authorization: `Bearer ${tokenA}` },
      payload: { title: 'My Secret Pack', description: 'Private only', isPublic: false },
    });
    expect(privPackRes.statusCode).toBe(201);
    const privPack = privPackRes.json().pack;
    expect(privPack.isPublic).toBe(false);
    expect(privPack.shareCode).toBeNull();

    const privStickerRes = await app.inject({
      method: 'POST',
      url: `/sticker-packs/${privPack.id}/stickers/confirm`,
      headers: { Authorization: `Bearer ${tokenA}` },
      payload: { name: 'secretwave', fileKey: privKey, width: 256, height: 256 },
    });
    expect(privStickerRes.statusCode).toBe(201);
    const privSticker = privStickerRes.json().sticker;

    // Sharing / saving / copying / favoriting User A's private pack/sticker as User B MUST fail
    const sharePrivateRes = await app.inject({
      method: 'POST',
      url: `/sticker-packs/${privPack.id}/share`,
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    expect(sharePrivateRes.statusCode).toBe(403);

    const savePrivateRes = await app.inject({
      method: 'POST',
      url: `/sticker-packs/${privPack.id}/save`,
      headers: { Authorization: `Bearer ${tokenB}` },
    });
    expect(savePrivateRes.statusCode).toBe(403);

    const favPrivateRes = await app.inject({
      method: 'POST',
      url: `/stickers/${privSticker.id}/favorite`,
      headers: { Authorization: `Bearer ${tokenB}` },
    });
    expect(favPrivateRes.statusCode).toBe(403);

    const copyPrivateRes = await app.inject({
      method: 'POST',
      url: `/stickers/${privSticker.id}/copy`,
      headers: { Authorization: `Bearer ${tokenB}` },
      payload: { newPackName: 'Stolen Pack' },
    });
    expect(copyPrivateRes.statusCode).toBe(403);

    // Inspecting private sticker as User B returns redacted info & canUse=false
    const inspectPrivateB = await app.inject({
      method: 'GET',
      url: `/stickers/${privSticker.id}/info`,
      headers: { Authorization: `Bearer ${tokenB}` },
    });
    expect(inspectPrivateB.statusCode).toBe(200);
    expect(inspectPrivateB.json().canUse).toBe(false);
    expect(inspectPrivateB.json().pack.name).toBe('Private Pack');
    expect(inspectPrivateB.json().pack.isPublic).toBe(false);

    // User A creates a Public Pack, uploads a sticker, and shares it
    const pubPackRes = await app.inject({
      method: 'POST',
      url: '/sticker-packs',
      headers: { Authorization: `Bearer ${tokenA}` },
      payload: { title: 'Public Vibes', description: 'For everyone', isPublic: true },
    });
    expect(pubPackRes.statusCode).toBe(201);
    const pubPack = pubPackRes.json().pack;
    expect(pubPack.isPublic).toBe(true);
    expect(pubPack.shareCode).toBeTruthy();

    const pubStickerRes = await app.inject({
      method: 'POST',
      url: `/sticker-packs/${pubPack.id}/stickers/confirm`,
      headers: { Authorization: `Bearer ${tokenA}` },
      payload: { name: 'partycat', fileKey: pubKey, width: 256, height: 256 },
    });
    const pubSticker = pubStickerRes.json().sticker;

    // Share endpoint returns shareCode + sharePath
    const shareRes = await app.inject({
      method: 'POST',
      url: `/sticker-packs/${pubPack.id}/share`,
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    expect(shareRes.statusCode).toBe(200);
    const shareCode = shareRes.json().shareCode;
    expect(shareRes.json().sharePath).toBe(`/stickers/pack/${shareCode}`);

    // Shared preview accessible without auth and with User B auth
    const previewAnon = await app.inject({
      method: 'GET',
      url: `/sticker-packs/shared/${shareCode}`,
    });
    expect(previewAnon.statusCode).toBe(200);
    expect(previewAnon.json().pack.name).toBe('Public Vibes');
    expect(previewAnon.json().stickers).toHaveLength(1);

    // User B saves the shared pack, favorites the sticker, inspects it, copies it to own pack, and searches
    const saveSharedRes = await app.inject({
      method: 'POST',
      url: `/sticker-packs/shared/${shareCode}/save`,
      headers: { Authorization: `Bearer ${tokenB}` },
    });
    expect(saveSharedRes.statusCode).toBe(200);
    expect(saveSharedRes.json().isSaved).toBe(true);

    const savedListB = await app.inject({
      method: 'GET',
      url: '/sticker-packs?scope=saved&includeStickers=1',
      headers: { Authorization: `Bearer ${tokenB}` },
    });
    expect(savedListB.statusCode).toBe(200);
    expect(savedListB.json().packs.some((p: any) => p.id === pubPack.id && p.isSaved === true)).toBe(true);

    const favRes = await app.inject({
      method: 'POST',
      url: `/stickers/${pubSticker.id}/favorite`,
      headers: { Authorization: `Bearer ${tokenB}` },
    });
    expect(favRes.statusCode).toBe(200);

    const inspectPubB = await app.inject({
      method: 'GET',
      url: `/stickers/${pubSticker.id}/info`,
      headers: { Authorization: `Bearer ${tokenB}` },
    });
    expect(inspectPubB.statusCode).toBe(200);
    expect(inspectPubB.json().canUse).toBe(true);
    expect(inspectPubB.json().isSaved).toBe(true);
    expect(inspectPubB.json().isFavorited).toBe(true);

    const copyRes = await app.inject({
      method: 'POST',
      url: `/stickers/${pubSticker.id}/copy`,
      headers: { Authorization: `Bearer ${tokenB}` },
      payload: { newPackName: 'User B Remixes', name: 'mycat' },
    });
    expect(copyRes.statusCode).toBe(201);
    expect(copyRes.json().sticker.name).toBe('mycat');
    expect(copyRes.json().pack.name).toBe('User B Remixes');
    expect(copyRes.json().sticker.fileKey).toMatch(new RegExp(`^stickers/${userB}/.+\\.webp$`));

    const searchRes = await app.inject({
      method: 'GET',
      url: '/stickers/search?q=party',
      headers: { Authorization: `Bearer ${tokenB}` },
    });
    expect(searchRes.statusCode).toBe(200);
    expect(searchRes.json().stickers.some((s: any) => s.id === pubSticker.id)).toBe(true);

    // User A switches Public Vibes -> Private: shareCode revoked, User B loses access & favorites filtered
    const makePrivateRes = await app.inject({
      method: 'PATCH',
      url: `/sticker-packs/${pubPack.id}`,
      headers: { Authorization: `Bearer ${tokenA}` },
      payload: { isPublic: false },
    });
    expect(makePrivateRes.statusCode).toBe(200);
    expect(makePrivateRes.json().pack.isPublic).toBe(false);
    expect(makePrivateRes.json().pack.shareCode).toBeNull();

    const oldLinkAfterPrivate = await app.inject({
      method: 'GET',
      url: `/sticker-packs/shared/${shareCode}`,
      headers: { Authorization: `Bearer ${tokenB}` },
    });
    expect(oldLinkAfterPrivate.statusCode).toBe(404);

    const favsAfterPrivateB = await app.inject({
      method: 'GET',
      url: '/stickers/favorites',
      headers: { Authorization: `Bearer ${tokenB}` },
    });
    expect(favsAfterPrivateB.statusCode).toBe(200);
    expect(favsAfterPrivateB.json().favorites.some((f: any) => f.sticker.id === pubSticker.id)).toBe(false);
  });
});
