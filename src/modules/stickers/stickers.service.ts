import crypto from 'node:crypto';
import { createPresignedPost, type PresignedPost } from '@aws-sdk/s3-presigned-post';
import { ObjectId } from 'mongodb';
import { z } from 'zod';
import { env } from '../../config/env.js';
import {
  getBannedHashtagsCollection,
  getProfilesCollection,
  getStickerPacksCollection,
  getStickersCollection,
  type StickerDocument,
  type StickerFormat,
  type StickerPackDocument,
  type StickerPackOwnerType,
} from '../../db/mongo.js';
import {
  computePublicUrl,
  getS3Client,
  type PresignedUploadSlot,
} from '../../lib/r2.js';
import * as r2Lib from '../../lib/r2.js';
import {
  BadRequestError,
  ForbiddenError,
  NotFoundError,
} from '../../utils/errors.js';

export const ACCEPTED_STICKER_MIME_TYPES = [
  'image/webp',
  'image/gif',
  'image/apng',
  'image/png',
] as const;

export type AcceptedStickerMimeType = (typeof ACCEPTED_STICKER_MIME_TYPES)[number];

const MIME_TO_EXT_AND_FORMAT: Record<
  AcceptedStickerMimeType,
  { ext: StickerFormat; format: StickerFormat }
> = {
  'image/webp': { ext: 'webp', format: 'webp' },
  'image/gif': { ext: 'gif', format: 'gif' },
  'image/apng': { ext: 'apng', format: 'apng' },
  'image/png': { ext: 'png', format: 'png' },
};

const EXT_TO_FORMAT: Record<string, StickerFormat> = {
  webp: 'webp',
  gif: 'gif',
  apng: 'apng',
  png: 'png',
};

const PERMISSION_MANAGE_SPACE = 1n << 3n;
const PERMISSION_ADMINISTRATOR = 1n << 7n;
const MAX_STICKERS_PER_PACK = 120;

export const stickerUploadUrlSchema = z.object({
  contentType: z.enum(ACCEPTED_STICKER_MIME_TYPES),
  contentLength: z.coerce.number().int().min(1).max(env.MAX_STICKER_BYTES),
  spaceId: z.string().trim().min(1).max(64).optional(),
});

export const stickerPackConfirmSchema = z.object({
  name: z.string().trim().min(1, 'Pack name must be 1-50 characters').max(50),
  coverStickerKey: z.string().trim().min(1).max(512),
  ownerType: z.enum(['user', 'space']).optional(),
  spaceId: z.string().trim().min(1).max(64).optional(),
});

export const stickerItemUploadUrlSchema = z.object({
  contentType: z.enum(ACCEPTED_STICKER_MIME_TYPES),
  contentLength: z.coerce.number().int().min(1).max(env.MAX_STICKER_BYTES),
});

export const stickerItemConfirmSchema = z.object({
  name: z
    .string()
    .trim()
    .regex(/^[a-z0-9]{1,30}$/, 'Sticker name must be 1-30 lowercase alphanumeric characters'),
  fileKey: z.string().trim().min(1).max(512),
  width: z.coerce.number().int().min(1).max(4096),
  height: z.coerce.number().int().min(1).max(4096),
});

export interface SpacePermissionStatus {
  isMember: boolean;
  isOwner: boolean;
  permissions: string;
}

export interface StickerPackDTO {
  id: string;
  ownerId: string;
  ownerType: StickerPackOwnerType;
  spaceId: string | null;
  name: string;
  coverStickerKey: string;
  coverStickerUrl: string;
  isPublic: boolean;
  usageCount: number;
  stickerCount?: number;
  stickers?: StickerDTO[];
  createdAt: string;
  updatedAt: string;
}

export interface StickerDTO {
  id: string;
  packId: string;
  name: string;
  fileKey: string;
  fileUrl: string;
  format: StickerFormat;
  width: number;
  height: number;
  sizeBytes: number;
  createdAt: string;
}

export function isValidStickerKeyForScope(scopeId: string, objectKey: string): boolean {
  if (!scopeId || objectKey.includes('..')) return false;
  return objectKey.startsWith(`stickers/${scopeId}/`);
}

function resolveStickerFormat(objectKey: string, storedContentType?: string): StickerFormat {
  if (storedContentType) {
    const normalized = storedContentType.split(';')[0]?.trim().toLowerCase();
    if (normalized && normalized in MIME_TO_EXT_AND_FORMAT) {
      return MIME_TO_EXT_AND_FORMAT[normalized as AcceptedStickerMimeType].format;
    }
    if (normalized && normalized !== 'application/octet-stream') {
      throw new BadRequestError(
        'Uploaded sticker format is not allowed (webp, gif, apng, png only)',
        'unsupported_sticker_format'
      );
    }
  }

  const ext = objectKey.split('.').pop()?.toLowerCase() || '';
  if (ext in EXT_TO_FORMAT) {
    return EXT_TO_FORMAT[ext];
  }
  throw new BadRequestError(
    'Uploaded sticker extension is not allowed (webp, gif, apng, png only)',
    'unsupported_sticker_format'
  );
}

export async function createStickerPresignedUpload(
  scopeId: string,
  contentType: AcceptedStickerMimeType,
  contentLength: number
): Promise<PresignedUploadSlot> {
  if (contentLength <= 0 || contentLength > env.MAX_STICKER_BYTES) {
    throw new BadRequestError(
      `Sticker size exceeds maximum allowed limit of ${env.MAX_STICKER_BYTES} bytes`,
      'file_too_large'
    );
  }

  const info = MIME_TO_EXT_AND_FORMAT[contentType];
  if (!info) {
    throw new BadRequestError(
      'Sticker format must be image/webp, image/gif, image/apng, or image/png',
      'unsupported_sticker_format'
    );
  }

  const s3 = getS3Client();
  const objectKey = `stickers/${scopeId}/${crypto.randomUUID()}.${info.ext}`;
  const expiresInSeconds = 300;

  const presignedPost: PresignedPost = await createPresignedPost(s3, {
    Bucket: env.R2_BUCKET,
    Key: objectKey,
    Conditions: [
      ['content-length-range', 1, env.MAX_STICKER_BYTES],
      ['eq', '$Content-Type', contentType],
      ['eq', '$key', objectKey],
      ['eq', '$success_action_status', '204'],
    ],
    Fields: {
      'Content-Type': contentType,
      key: objectKey,
      success_action_status: '204',
    },
    Expires: expiresInSeconds,
  });

  let uploadUrl = presignedPost.url;
  if (env.R2_CLIENT_ENDPOINT) {
    uploadUrl = uploadUrl.replace(env.R2_ENDPOINT, env.R2_CLIENT_ENDPOINT);
  } else if (uploadUrl.includes('://minio:')) {
    uploadUrl = uploadUrl.replace('://minio:', '://localhost:');
  }

  return {
    uploadUrl,
    fields: presignedPost.fields,
    objectKey,
    expiresAt: new Date(Date.now() + expiresInSeconds * 1000).toISOString(),
    maxBytes: env.MAX_STICKER_BYTES,
  };
}

export async function fetchSpacePermissionStatus(
  spaceId: string,
  userId: string
): Promise<SpacePermissionStatus> {
  try {
    const base = env.SPACES_SERVICE_URL.replace(/\/+$/, '');
    const url = `${base}/spaces/${encodeURIComponent(spaceId)}/permissions/${encodeURIComponent(userId)}`;
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        'x-internal-token': env.INTERNAL_TOKEN,
        'Content-Type': 'application/json',
      },
      signal: AbortSignal.timeout(3000),
    });

    if (!res.ok) {
      return { isMember: false, isOwner: false, permissions: '0' };
    }

    const body = (await res.json()) as Partial<SpacePermissionStatus>;
    return {
      isMember: Boolean(body.isMember),
      isOwner: Boolean(body.isOwner),
      permissions: typeof body.permissions === 'string' ? body.permissions : '0',
    };
  } catch {
    return { isMember: false, isOwner: false, permissions: '0' };
  }
}

export function hasManageSpacePermission(status: SpacePermissionStatus): boolean {
  if (!status.isMember) return false;
  if (status.isOwner) return true;
  try {
    const bits = BigInt(status.permissions || '0');
    return (bits & (PERMISSION_MANAGE_SPACE | PERMISSION_ADMINISTRATOR)) !== 0n;
  } catch {
    return false;
  }
}

export function formatStickerPack(
  doc: StickerPackDocument,
  stickers?: StickerDTO[],
  stickerCount?: number
): StickerPackDTO {
  const id = doc._id ? String(doc._id) : '';
  return {
    id,
    ownerId: doc.ownerId,
    ownerType: doc.ownerType,
    spaceId: doc.spaceId ?? null,
    name: doc.name,
    coverStickerKey: doc.coverStickerKey,
    coverStickerUrl: computePublicUrl(doc.coverStickerKey) || doc.coverStickerUrl,
    isPublic: Boolean(doc.isPublic),
    usageCount: Number(doc.usageCount ?? 0),
    ...(stickerCount !== undefined ? { stickerCount } : {}),
    ...(stickers !== undefined ? { stickers } : {}),
    createdAt: doc.createdAt instanceof Date ? doc.createdAt.toISOString() : String(doc.createdAt),
    updatedAt: doc.updatedAt instanceof Date ? doc.updatedAt.toISOString() : String(doc.updatedAt),
  };
}

export function formatSticker(doc: StickerDocument): StickerDTO {
  return {
    id: doc.id,
    packId: doc.packId,
    name: doc.name,
    fileKey: doc.fileKey,
    fileUrl: computePublicUrl(doc.fileKey) || doc.fileUrl,
    format: doc.format,
    width: doc.width,
    height: doc.height,
    sizeBytes: doc.sizeBytes,
    createdAt: doc.createdAt instanceof Date ? doc.createdAt.toISOString() : String(doc.createdAt),
  };
}

export class StickerService {
  constructor(
    private readonly deps: {
      presignUpload?: typeof createStickerPresignedUpload;
      headObj?: typeof r2Lib.headObject;
      deleteObj?: typeof r2Lib.deleteObject;
      spacePermFetcher?: typeof fetchSpacePermissionStatus;
    } = {}
  ) {}

  private get presign() {
    return this.deps.presignUpload ?? createStickerPresignedUpload;
  }

  private get head() {
    return this.deps.headObj ?? ((key: string) => r2Lib.headObject(key));
  }

  private get removeObj() {
    return this.deps.deleteObj ?? ((key: string) => r2Lib.deleteObject(key));
  }

  private get getSpacePerms() {
    return this.deps.spacePermFetcher ?? fetchSpacePermissionStatus;
  }

  private async requireManageSpace(spaceId: string, userId: string): Promise<void> {
    const status = await this.getSpacePerms(spaceId, userId);
    if (!hasManageSpacePermission(status)) {
      throw new ForbiddenError(
        'MANAGE_SPACE permission required to manage stickers in this space',
        'forbidden'
      );
    }
  }

  private async requireCanViewPack(pack: StickerPackDocument, userId?: string): Promise<void> {
    if (pack.isPublic) return;
    if (!userId) {
      throw new ForbiddenError('Sticker pack is private', 'forbidden');
    }
    if (pack.ownerType === 'user') {
      if (pack.ownerId === userId) return;
      throw new ForbiddenError('You do not have access to this sticker pack', 'forbidden');
    }
    if (pack.ownerType === 'space' && pack.spaceId) {
      const status = await this.getSpacePerms(pack.spaceId, userId);
      if (status.isMember) return;
    }
    throw new ForbiddenError('You do not have access to this sticker pack', 'forbidden');
  }

  private async requireCanManagePack(
    pack: StickerPackDocument,
    userId: string,
    allowAdmin = false
  ): Promise<void> {
    if (pack.ownerType === 'space') {
      if (!pack.spaceId) {
        throw new ForbiddenError('Invalid space sticker pack metadata', 'forbidden');
      }
      const status = await this.getSpacePerms(pack.spaceId, userId);
      if (hasManageSpacePermission(status)) return;
    } else if (pack.ownerId === userId) {
      return;
    }

    if (allowAdmin) {
      const profile = await getProfilesCollection().findOne({ userId });
      if (profile?.isAdmin) return;
    }

    throw new ForbiddenError('You do not have permission to modify this sticker pack', 'forbidden');
  }

  private parsePackFilter(packId: string): { _id: ObjectId } {
    if (!ObjectId.isValid(packId)) {
      throw new NotFoundError('Sticker pack not found', 'sticker_pack_not_found');
    }
    return { _id: new ObjectId(packId) };
  }

  private async findPackOrThrow(packId: string): Promise<StickerPackDocument> {
    const pack = await getStickerPacksCollection().findOne(this.parsePackFilter(packId));
    if (!pack) {
      throw new NotFoundError('Sticker pack not found', 'sticker_pack_not_found');
    }
    return pack;
  }

  private async validateUploadedAsset(scopeId: string, objectKey: string) {
    if (!isValidStickerKeyForScope(scopeId, objectKey)) {
      throw new BadRequestError(
        'Sticker object key does not match owner scope',
        'invalid_object_key'
      );
    }

    const meta = await this.head(objectKey);
    if (!meta) {
      throw new BadRequestError('Sticker object does not exist in storage', 'object_not_found');
    }

    if (meta.contentLength <= 0 || meta.contentLength > env.MAX_STICKER_BYTES) {
      throw new BadRequestError(
        `Sticker size exceeds maximum allowed ${env.MAX_STICKER_BYTES} bytes`,
        'file_too_large'
      );
    }

    const format = resolveStickerFormat(objectKey, meta.contentType);
    return { meta, format };
  }

  async createPackCoverUploadUrl(
    userId: string,
    input: { contentType: AcceptedStickerMimeType; contentLength: number; spaceId?: string }
  ): Promise<PresignedUploadSlot> {
    if (input.spaceId) {
      await this.requireManageSpace(input.spaceId, userId);
      return this.presign(input.spaceId, input.contentType, input.contentLength);
    }
    return this.presign(userId, input.contentType, input.contentLength);
  }

  async confirmPackCreation(
    userId: string,
    input: {
      name: string;
      coverStickerKey: string;
      ownerType?: StickerPackOwnerType;
      spaceId?: string;
    }
  ): Promise<StickerPackDTO> {
    const ownerType: StickerPackOwnerType = input.spaceId
      ? 'space'
      : input.ownerType || 'user';

    if (ownerType === 'space') {
      if (!input.spaceId) {
        throw new BadRequestError('spaceId is required for space-owned sticker packs', 'validation_error');
      }
      await this.requireManageSpace(input.spaceId, userId);
    }

    const scopeId = ownerType === 'space' ? input.spaceId! : userId;
    await this.validateUploadedAsset(scopeId, input.coverStickerKey);

    const now = new Date();
    const doc: StickerPackDocument = {
      _id: new ObjectId(),
      ownerId: userId,
      ownerType,
      spaceId: ownerType === 'space' ? input.spaceId! : null,
      name: input.name.trim(),
      coverStickerKey: input.coverStickerKey,
      coverStickerUrl: computePublicUrl(input.coverStickerKey) || '',
      isPublic: false,
      usageCount: 0,
      createdAt: now,
      updatedAt: now,
    };

    await getStickerPacksCollection().insertOne(doc as any);
    return formatStickerPack(doc, [], 0);
  }

  async listPacks(
    userId: string,
    options?: {
      scope?: 'mine' | 'public' | 'trending';
      spaceId?: string;
      includeStickers?: boolean;
      limit?: number;
    }
  ): Promise<StickerPackDTO[]> {
    const packsCol = getStickerPacksCollection();
    const limit = Math.min(Math.max(options?.limit ?? 50, 1), 100);
    let docs: StickerPackDocument[];

    if (options?.spaceId) {
      const status = await this.getSpacePerms(options.spaceId, userId);
      if (!status.isMember) {
        throw new ForbiddenError('You must be a member of this space to view its sticker packs', 'forbidden');
      }
      docs = await packsCol
        .find({ ownerType: 'space', spaceId: options.spaceId })
        .sort({ createdAt: -1 })
        .limit(limit)
        .toArray();
    } else if (options?.scope === 'public' || options?.scope === 'trending') {
      docs = await packsCol
        .find({ isPublic: true })
        .sort({ usageCount: -1, createdAt: -1 })
        .limit(limit)
        .toArray();
    } else {
      docs = await packsCol
        .find({ ownerId: userId, ownerType: 'user' })
        .sort({ createdAt: -1 })
        .limit(limit)
        .toArray();
    }

    if (!options?.includeStickers || docs.length === 0) {
      return docs.map((d) => formatStickerPack(d));
    }

    const packIds = docs.map((d) => String(d._id));
    const stickerDocs = await getStickersCollection()
      .find({ packId: { $in: packIds } })
      .sort({ createdAt: 1 })
      .toArray();

    const byPack = new Map<string, StickerDTO[]>();
    for (const s of stickerDocs) {
      const formatted = formatSticker(s);
      const list = byPack.get(s.packId) ?? [];
      list.push(formatted);
      byPack.set(s.packId, list);
    }

    return docs.map((d) => {
      const list = byPack.get(String(d._id)) ?? [];
      return formatStickerPack(d, list, list.length);
    });
  }

  async getPackWithStickers(
    packId: string,
    userId: string
  ): Promise<{ pack: StickerPackDTO; stickers: StickerDTO[] }> {
    const pack = await this.findPackOrThrow(packId);
    await this.requireCanViewPack(pack, userId);

    const rows = await getStickersCollection()
      .find({ packId: String(pack._id) })
      .sort({ createdAt: 1 })
      .toArray();

    const stickers = rows.map(formatSticker);
    return {
      pack: formatStickerPack(pack, stickers, stickers.length),
      stickers,
    };
  }

  async createStickerItemUploadUrl(
    packId: string,
    userId: string,
    input: { contentType: AcceptedStickerMimeType; contentLength: number }
  ): Promise<PresignedUploadSlot> {
    const pack = await this.findPackOrThrow(packId);
    await this.requireCanManagePack(pack, userId);

    const existingCount = await getStickersCollection().countDocuments({ packId: String(pack._id) });
    if (existingCount >= MAX_STICKERS_PER_PACK) {
      throw new BadRequestError(
        `Sticker pack has reached the maximum of ${MAX_STICKERS_PER_PACK} stickers`,
        'sticker_limit_reached'
      );
    }

    const scopeId = pack.ownerType === 'space' ? pack.spaceId! : pack.ownerId;
    return this.presign(scopeId, input.contentType, input.contentLength);
  }

  async confirmStickerItem(
    packId: string,
    userId: string,
    input: { name: string; fileKey: string; width: number; height: number }
  ): Promise<StickerDTO> {
    const pack = await this.findPackOrThrow(packId);
    await this.requireCanManagePack(pack, userId);

    const scopeId = pack.ownerType === 'space' ? pack.spaceId! : pack.ownerId;
    const { meta, format } = await this.validateUploadedAsset(scopeId, input.fileKey);

    const now = new Date();
    const stickerId = crypto.randomUUID();
    const doc: StickerDocument = {
      _id: new ObjectId(),
      id: stickerId,
      packId: String(pack._id),
      name: input.name.trim(),
      fileKey: input.fileKey,
      fileUrl: computePublicUrl(input.fileKey) || '',
      format,
      width: input.width,
      height: input.height,
      sizeBytes: meta.contentLength,
      createdAt: now,
    };

    await getStickersCollection().insertOne(doc as any);
    await getStickerPacksCollection().updateOne(
      { _id: pack._id },
      { $set: { updatedAt: now } }
    );

    return formatSticker(doc);
  }

  async deleteSticker(packId: string, stickerId: string, userId: string): Promise<void> {
    const pack = await this.findPackOrThrow(packId);
    await this.requireCanManagePack(pack, userId);

    const stickersCol = getStickersCollection();
    const filter: Record<string, unknown> = ObjectId.isValid(stickerId)
      ? { packId: String(pack._id), $or: [{ id: stickerId }, { _id: new ObjectId(stickerId) }] }
      : { packId: String(pack._id), id: stickerId };

    const deleted = await stickersCol.findOneAndDelete(filter);
    if (!deleted) {
      throw new NotFoundError('Sticker not found in this pack', 'sticker_not_found');
    }

    await this.removeObj(deleted.fileKey);
    await getStickerPacksCollection().updateOne(
      { _id: pack._id },
      { $set: { updatedAt: new Date() } }
    );
  }

  async deletePack(packId: string, userId: string): Promise<void> {
    const pack = await this.findPackOrThrow(packId);
    await this.requireCanManagePack(pack, userId, true);

    const pid = String(pack._id);
    const stickersCol = getStickersCollection();
    const items = await stickersCol.find({ packId: pid }).toArray();

    await stickersCol.deleteMany({ packId: pid });
    await getStickerPacksCollection().deleteOne({ _id: pack._id });

    const keysToDelete = new Set<string>([
      pack.coverStickerKey,
      ...items.map((item) => item.fileKey),
    ]);
    await Promise.all(
      Array.from(keysToDelete)
        .filter(Boolean)
        .map((key) => this.removeObj(key))
    );
  }

  async publishPack(
    packId: string,
    userId: string,
    desiredPublic = true
  ): Promise<StickerPackDTO> {
    const pack = await this.findPackOrThrow(packId);
    await this.requireCanManagePack(pack, userId, true);

    if (desiredPublic) {
      const banned = await getBannedHashtagsCollection().find().toArray();
      const lowerName = pack.name.toLowerCase();
      for (const entry of banned) {
        if (entry.tag && lowerName.includes(entry.tag.toLowerCase())) {
          throw new ForbiddenError(
            'Sticker pack name violates moderation policy',
            'moderation_blocked'
          );
        }
      }
    }

    const now = new Date();
    const updated = await getStickerPacksCollection().findOneAndUpdate(
      { _id: pack._id },
      { $set: { isPublic: desiredPublic, updatedAt: now } },
      { returnDocument: 'after' }
    );

    return formatStickerPack((updated as StickerPackDocument) || { ...pack, isPublic: desiredPublic, updatedAt: now });
  }

  async resolveStickerInternal(
    stickerId: string,
    options?: { userId?: string; trackUsage?: boolean }
  ): Promise<{ sticker: StickerDTO; pack: StickerPackDTO }> {
    const stickersCol = getStickersCollection();
    const filter: Record<string, unknown> = ObjectId.isValid(stickerId)
      ? { $or: [{ id: stickerId }, { _id: new ObjectId(stickerId) }] }
      : { id: stickerId };

    const sticker = await stickersCol.findOne(filter);
    if (!sticker) {
      throw new NotFoundError('Sticker not found', 'sticker_not_found');
    }

    const pack = await this.findPackOrThrow(sticker.packId);
    if (options?.userId) {
      await this.requireCanViewPack(pack, options.userId);
    }

    if (options?.trackUsage) {
      await getStickerPacksCollection().updateOne(
        { _id: pack._id },
        { $inc: { usageCount: 1 } }
      );
    }

    return {
      sticker: formatSticker(sticker),
      pack: formatStickerPack(pack),
    };
  }

  async batchLookupInternal(stickerIds: string[]): Promise<StickerDTO[]> {
    const cleaned = Array.from(new Set(stickerIds.map((s) => s.trim()).filter(Boolean))).slice(0, 100);
    if (cleaned.length === 0) return [];
    const rows = await getStickersCollection()
      .find({ id: { $in: cleaned } })
      .toArray();
    return rows.map(formatSticker);
  }
}

export const defaultStickerService = new StickerService();
