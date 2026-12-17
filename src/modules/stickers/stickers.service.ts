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
  getUserFavoriteStickersCollection,
  getUserSavedStickerPacksCollection,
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
  description: z.string().trim().max(300).optional(),
  isPublic: z.boolean().optional(),
  coverStickerKey: z.string().trim().min(1).max(512),
  ownerType: z.enum(['user', 'space']).optional(),
  spaceId: z.string().trim().min(1).max(64).optional(),
});

export const stickerPackUpdateSchema = z.object({
  name: z.string().trim().min(1, 'Pack name must be 1-50 characters').max(50).optional(),
  description: z.string().trim().max(300).optional(),
  isPublic: z.boolean().optional(),
  coverStickerKey: z.string().trim().max(512).optional(),
});

export const stickerCopySchema = z.object({
  targetPackId: z.string().trim().min(1).max(64).optional(),
  newPackName: z.string().trim().min(1, 'Pack name must be 1-50 characters').max(50).optional(),
  newPackIsPublic: z.boolean().optional(),
  name: z
    .string()
    .trim()
    .regex(/^[a-z0-9]{1,30}$/, 'Sticker name must be 1-30 lowercase alphanumeric characters')
    .optional(),
});

export const stickerPackCreateSchema = z
  .object({
    title: z.string().trim().min(1, 'Pack name must be 1-50 characters').max(50).optional(),
    name: z.string().trim().min(1, 'Pack name must be 1-50 characters').max(50).optional(),
    description: z.string().trim().max(300).optional(),
    isPublic: z.boolean().optional(),
    coverStickerKey: z.string().trim().max(512).optional(),
    ownerType: z.enum(['user', 'space']).optional(),
    spaceId: z.string().trim().min(1).max(64).optional(),
  })
  .refine((v) => Boolean((v.title ?? v.name)?.trim()), {
    message: 'Pack name must be 1-50 characters',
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
  description: string;
  coverStickerKey: string;
  coverStickerUrl: string;
  isPublic: boolean;
  shareCode: string | null;
  usageCount: number;
  installCount: number;
  isSaved?: boolean;
  isOwner?: boolean;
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

export interface StickerInspectResult {
  sticker: StickerDTO;
  pack: StickerPackDTO;
  canUse: boolean;
  canSavePack: boolean;
  canSharePack: boolean;
  isOwner: boolean;
  isSaved: boolean;
  isFavorited: boolean;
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
  stickerCount?: number,
  viewer?: { userId?: string; isSaved?: boolean; isOwner?: boolean }
): StickerPackDTO {
  const id = doc._id ? String(doc._id) : '';
  const isPublic = Boolean(doc.isPublic);
  const isOwner =
    viewer?.isOwner !== undefined
      ? viewer.isOwner
      : Boolean(viewer?.userId && doc.ownerId === viewer.userId);

  return {
    id,
    ownerId: doc.ownerId,
    ownerType: doc.ownerType,
    spaceId: doc.spaceId ?? null,
    name: doc.name,
    description: doc.description || '',
    coverStickerKey: doc.coverStickerKey,
    coverStickerUrl: computePublicUrl(doc.coverStickerKey) || doc.coverStickerUrl,
    isPublic,
    shareCode: isPublic ? doc.shareCode ?? null : null,
    usageCount: Number(doc.usageCount ?? 0),
    installCount: Number(doc.installCount ?? 0),
    ...(viewer?.isSaved !== undefined ? { isSaved: viewer.isSaved } : {}),
    ...(viewer?.userId !== undefined ? { isOwner } : {}),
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
      copyObj?: typeof r2Lib.copyObject;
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

  private get copyObj() {
    return (
      this.deps.copyObj ??
      ((src: string, dest: string) => r2Lib.copyObject(src, dest))
    );
  }

  private get getSpacePerms() {
    return this.deps.spacePermFetcher ?? fetchSpacePermissionStatus;
  }

  private generateShareCode(): string {
    return crypto.randomBytes(8).toString('base64url');
  }

  private async canUserViewPack(pack: StickerPackDocument, userId?: string): Promise<boolean> {
    if (pack.isPublic) return true;
    if (!userId) return false;
    if (pack.ownerType === 'user') {
      return pack.ownerId === userId;
    }
    if (pack.ownerType === 'space' && pack.spaceId) {
      const status = await this.getSpacePerms(pack.spaceId, userId);
      return status.isMember;
    }
    return false;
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

  private async assertNameSafeForPublic(name: string): Promise<void> {
    const banned = await getBannedHashtagsCollection().find().toArray();
    const lowerName = name.toLowerCase();
    for (const entry of banned) {
      if (entry.tag && lowerName.includes(entry.tag.toLowerCase())) {
        throw new ForbiddenError(
          'Sticker pack name violates moderation policy',
          'moderation_blocked'
        );
      }
    }
  }

  private async findStickerOrThrow(stickerId: string): Promise<StickerDocument> {
    const filter: Record<string, unknown> = ObjectId.isValid(stickerId)
      ? { $or: [{ id: stickerId }, { _id: new ObjectId(stickerId) }] }
      : { id: stickerId };

    const sticker = await getStickersCollection().findOne(filter);
    if (!sticker) {
      throw new NotFoundError('Sticker not found', 'sticker_not_found');
    }
    return sticker;
  }

  private async getUserSavedPackIds(userId: string): Promise<Set<string>> {
    if (!userId) return new Set();
    const rows = await getUserSavedStickerPacksCollection()
      .find({ userId })
      .sort({ addedAt: -1 })
      .toArray();
    return new Set(rows.map((r) => r.packId));
  }

  private async formatPackListForViewer(
    docs: StickerPackDocument[],
    userId: string,
    options?: { includeStickers?: boolean; savedIds?: Set<string> }
  ): Promise<StickerPackDTO[]> {
    if (docs.length === 0) return [];
    const savedIds = options?.savedIds ?? (await this.getUserSavedPackIds(userId));
    const packIds = docs.map((d) => String(d._id));

    if (!options?.includeStickers) {
      const countRows = await getStickersCollection()
        .aggregate<{ _id: string; count: number }>([
          { $match: { packId: { $in: packIds } } },
          { $group: { _id: '$packId', count: { $sum: 1 } } },
        ])
        .toArray();
      const countByPack = new Map(countRows.map((c) => [c._id, c.count]));
      return docs.map((d) => {
        const pid = String(d._id);
        return formatStickerPack(d, undefined, countByPack.get(pid) ?? 0, {
          userId,
          isSaved: savedIds.has(pid),
        });
      });
    }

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
      const pid = String(d._id);
      const list = byPack.get(pid) ?? [];
      return formatStickerPack(d, list, list.length, {
        userId,
        isSaved: savedIds.has(pid),
      });
    });
  }

  async createPack(
    userId: string,
    input: {
      title?: string;
      name?: string;
      description?: string;
      isPublic?: boolean;
      coverStickerKey?: string;
      ownerType?: StickerPackOwnerType;
      spaceId?: string;
    }
  ): Promise<StickerPackDTO> {
    const packName = (input.title ?? input.name ?? '').trim();
    if (!packName || packName.length > 50) {
      throw new BadRequestError('Pack name must be 1-50 characters', 'validation_error');
    }

    const ownerType: StickerPackOwnerType = input.spaceId
      ? 'space'
      : input.ownerType || 'user';

    if (ownerType === 'space') {
      if (!input.spaceId) {
        throw new BadRequestError('spaceId is required for space-owned sticker packs', 'validation_error');
      }
      await this.requireManageSpace(input.spaceId, userId);
    }

    const coverKey = input.coverStickerKey?.trim() || '';
    if (coverKey) {
      const scopeId = ownerType === 'space' ? input.spaceId! : userId;
      await this.validateUploadedAsset(scopeId, coverKey);
    }

    const isPublic = Boolean(input.isPublic);
    if (isPublic) {
      await this.assertNameSafeForPublic(packName);
    }

    const now = new Date();
    const doc: StickerPackDocument = {
      _id: new ObjectId(),
      ownerId: userId,
      ownerType,
      spaceId: ownerType === 'space' ? input.spaceId! : null,
      name: packName,
      description: input.description?.trim() || '',
      coverStickerKey: coverKey,
      coverStickerUrl: coverKey ? computePublicUrl(coverKey) || '' : '',
      isPublic,
      ...(isPublic ? { shareCode: this.generateShareCode() } : {}),
      usageCount: 0,
      installCount: 0,
      createdAt: now,
      updatedAt: now,
    };

    await getStickerPacksCollection().insertOne(doc as any);
    return formatStickerPack(doc, [], 0, { userId, isSaved: false, isOwner: true });
  }

  async confirmPackCreation(
    userId: string,
    input: {
      name: string;
      description?: string;
      isPublic?: boolean;
      coverStickerKey: string;
      ownerType?: StickerPackOwnerType;
      spaceId?: string;
    }
  ): Promise<StickerPackDTO> {
    return this.createPack(userId, {
      name: input.name,
      description: input.description,
      isPublic: input.isPublic,
      coverStickerKey: input.coverStickerKey,
      ownerType: input.ownerType,
      spaceId: input.spaceId,
    });
  }

  async listPacks(
    userId: string,
    options?: {
      scope?: 'mine' | 'saved' | 'available' | 'public' | 'trending';
      spaceId?: string;
      query?: string;
      includeStickers?: boolean;
      limit?: number;
    }
  ): Promise<StickerPackDTO[]> {
    const packsCol = getStickerPacksCollection();
    const limit = Math.min(Math.max(options?.limit ?? 50, 1), 100);
    const savedIds = await this.getUserSavedPackIds(userId);
    const q = options?.query?.trim();
    const safeRegex = q
      ? new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
      : null;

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
    } else if (options?.scope === 'saved') {
      const savedObjIds = Array.from(savedIds)
        .filter((id) => ObjectId.isValid(id))
        .map((id) => new ObjectId(id));
      if (savedObjIds.length === 0) return [];
      const candidates = await packsCol
        .find({ _id: { $in: savedObjIds }, isPublic: true })
        .sort({ usageCount: -1, createdAt: -1 })
        .limit(limit)
        .toArray();
      docs = candidates;
    } else if (options?.scope === 'available') {
      const ownDocs = await packsCol
        .find({ ownerId: userId, ownerType: 'user' })
        .sort({ createdAt: -1 })
        .limit(limit)
        .toArray();
      const ownSet = new Set(ownDocs.map((d) => String(d._id)));
      const savedObjIds = Array.from(savedIds)
        .filter((id) => !ownSet.has(id) && ObjectId.isValid(id))
        .map((id) => new ObjectId(id));
      const savedDocs =
        savedObjIds.length > 0
          ? await packsCol
              .find({ _id: { $in: savedObjIds }, isPublic: true })
              .sort({ usageCount: -1, createdAt: -1 })
              .limit(limit)
              .toArray()
          : [];
      docs = [...ownDocs, ...savedDocs].slice(0, limit);
    } else if (options?.scope === 'public' || options?.scope === 'trending') {
      let filter: Record<string, unknown> = { isPublic: true };
      if (safeRegex) {
        const matchingStickerPackIds = await getStickersCollection()
          .distinct('packId', { name: safeRegex });
        const matchedObjIds = matchingStickerPackIds
          .filter((pid) => ObjectId.isValid(pid))
          .map((pid) => new ObjectId(pid));
        filter = {
          isPublic: true,
          $or: [
            { name: safeRegex },
            { description: safeRegex },
            ...(matchedObjIds.length > 0 ? [{ _id: { $in: matchedObjIds } }] : []),
          ],
        };
      }
      docs = await packsCol
        .find(filter)
        .sort({ usageCount: -1, installCount: -1, createdAt: -1 })
        .limit(limit)
        .toArray();
    } else {
      docs = await packsCol
        .find({ ownerId: userId, ownerType: 'user' })
        .sort({ createdAt: -1 })
        .limit(limit)
        .toArray();
    }

    return this.formatPackListForViewer(docs, userId, {
      includeStickers: options?.includeStickers,
      savedIds,
    });
  }

  async getPackWithStickers(
    packId: string,
    userId: string
  ): Promise<{ pack: StickerPackDTO; stickers: StickerDTO[]; isSaved: boolean; isOwner: boolean }> {
    const pack = await this.findPackOrThrow(packId);
    await this.requireCanViewPack(pack, userId);

    const pid = String(pack._id);
    const [rows, savedDoc] = await Promise.all([
      getStickersCollection().find({ packId: pid }).sort({ createdAt: 1 }).toArray(),
      getUserSavedStickerPacksCollection().findOne({ userId, packId: pid }),
    ]);

    const isOwner = pack.ownerId === userId;
    const isSaved = Boolean(savedDoc);
    const stickers = rows.map(formatSticker);
    return {
      pack: formatStickerPack(pack, stickers, stickers.length, { userId, isSaved, isOwner }),
      stickers,
      isSaved,
      isOwner,
    };
  }

  async updatePack(
    packId: string,
    userId: string,
    input: { name?: string; description?: string; isPublic?: boolean; coverStickerKey?: string }
  ): Promise<StickerPackDTO> {
    const pack = await this.findPackOrThrow(packId);
    await this.requireCanManagePack(pack, userId, true);

    const nextName = input.name !== undefined ? input.name.trim() : pack.name;
    if (!nextName || nextName.length > 50) {
      throw new BadRequestError('Pack name must be 1-50 characters', 'validation_error');
    }
    const nextPublic = input.isPublic !== undefined ? input.isPublic : pack.isPublic;
    if (nextPublic) {
      await this.assertNameSafeForPublic(nextName);
    }

    const $set: Record<string, unknown> = {
      name: nextName,
      isPublic: nextPublic,
      updatedAt: new Date(),
    };
    if (input.description !== undefined) {
      $set.description = input.description.trim();
    }
    if (input.coverStickerKey !== undefined && input.coverStickerKey.trim()) {
      const scopeId = pack.ownerType === 'space' ? pack.spaceId! : pack.ownerId;
      await this.validateUploadedAsset(scopeId, input.coverStickerKey.trim());
      $set.coverStickerKey = input.coverStickerKey.trim();
      $set.coverStickerUrl = computePublicUrl(input.coverStickerKey.trim()) || '';
    }
    const updateDoc: Record<string, unknown> = { $set };
    if (nextPublic) {
      $set.shareCode = pack.shareCode || this.generateShareCode();
    } else {
      updateDoc.$unset = { shareCode: '' };
    }

    const updated = await getStickerPacksCollection().findOneAndUpdate(
      { _id: pack._id },
      updateDoc,
      { returnDocument: 'after' }
    );
    const finalDoc = (updated as StickerPackDocument) || { ...pack, ...$set };
    const saved = await getUserSavedStickerPacksCollection().findOne({
      userId,
      packId: String(pack._id),
    });
    return formatStickerPack(finalDoc, undefined, undefined, {
      userId,
      isSaved: Boolean(saved),
      isOwner: finalDoc.ownerId === userId,
    });
  }

  async sharePack(
    packId: string,
    userId: string
  ): Promise<{ shareCode: string; sharePath: string; pack: StickerPackDTO }> {
    const pack = await this.findPackOrThrow(packId);
    await this.requireCanViewPack(pack, userId);

    if (!pack.isPublic) {
      throw new ForbiddenError(
        'Private packs can only be used by you. Switch this pack to Public to share it.',
        'private_pack_cannot_be_shared'
      );
    }

    let finalDoc = pack;
    if (!pack.shareCode) {
      const shareCode = this.generateShareCode();
      const updated = await getStickerPacksCollection().findOneAndUpdate(
        { _id: pack._id },
        { $set: { shareCode, updatedAt: new Date() } },
        { returnDocument: 'after' }
      );
      if (updated) finalDoc = updated as StickerPackDocument;
    }

    const code = finalDoc.shareCode!;
    return {
      shareCode: code,
      sharePath: `/stickers/pack/${encodeURIComponent(code)}`,
      pack: formatStickerPack(finalDoc, undefined, undefined, {
        userId,
        isOwner: finalDoc.ownerId === userId,
      }),
    };
  }

  async getSharedPack(
    code: string,
    viewerUserId?: string
  ): Promise<{ pack: StickerPackDTO; stickers: StickerDTO[]; isSaved: boolean; isOwner: boolean }> {
    const cleaned = code.trim();
    const pack = await getStickerPacksCollection().findOne({ shareCode: cleaned });
    if (!pack) {
      throw new NotFoundError('Shared sticker pack not found', 'sticker_pack_not_found');
    }

    const isOwner = Boolean(viewerUserId && pack.ownerId === viewerUserId);
    if (!pack.isPublic && !isOwner) {
      throw new ForbiddenError(
        'This sticker pack is private and only usable by its creator.',
        'forbidden'
      );
    }

    const pid = String(pack._id);
    const [rows, savedDoc] = await Promise.all([
      getStickersCollection().find({ packId: pid }).sort({ createdAt: 1 }).toArray(),
      viewerUserId
        ? getUserSavedStickerPacksCollection().findOne({ userId: viewerUserId, packId: pid })
        : Promise.resolve(null),
    ]);

    const stickers = rows.map(formatSticker);
    const isSaved = Boolean(savedDoc);
    return {
      pack: formatStickerPack(pack, stickers, stickers.length, {
        userId: viewerUserId,
        isSaved,
        isOwner,
      }),
      stickers,
      isSaved,
      isOwner,
    };
  }

  async savePack(packId: string, userId: string): Promise<{ pack: StickerPackDTO; isSaved: boolean }> {
    const pack = await this.findPackOrThrow(packId);
    await this.requireCanViewPack(pack, userId);

    if (!pack.isPublic) {
      throw new ForbiddenError(
        'Private packs can only be used by their creator.',
        'private_pack_cannot_be_saved'
      );
    }

    const pid = String(pack._id);
    const savedCol = getUserSavedStickerPacksCollection();
    const existing = await savedCol.findOne({ userId, packId: pid });
    let finalPack = pack;

    if (!existing) {
      await savedCol.insertOne({ userId, packId: pid, addedAt: new Date() });
      const updated = await getStickerPacksCollection().findOneAndUpdate(
        { _id: pack._id },
        { $inc: { installCount: 1 } },
        { returnDocument: 'after' }
      );
      if (updated) finalPack = updated as StickerPackDocument;
    }

    return {
      pack: formatStickerPack(finalPack, undefined, undefined, {
        userId,
        isSaved: true,
        isOwner: finalPack.ownerId === userId,
      }),
      isSaved: true,
    };
  }

  async saveSharedPack(code: string, userId: string): Promise<{ pack: StickerPackDTO; isSaved: boolean }> {
    const pack = await getStickerPacksCollection().findOne({ shareCode: code.trim() });
    if (!pack) {
      throw new NotFoundError('Shared sticker pack not found', 'sticker_pack_not_found');
    }
    return this.savePack(String(pack._id), userId);
  }

  async unsavePack(packId: string, userId: string): Promise<void> {
    const pack = await this.findPackOrThrow(packId);
    const pid = String(pack._id);
    const res = await getUserSavedStickerPacksCollection().deleteOne({ userId, packId: pid });
    if (res.deletedCount > 0 && Number(pack.installCount ?? 0) > 0) {
      await getStickerPacksCollection().updateOne(
        { _id: pack._id, installCount: { $gt: 0 } },
        { $inc: { installCount: -1 } }
      );
    }
  }

  async inspectSticker(stickerId: string, userId: string): Promise<StickerInspectResult> {
    const sticker = await this.findStickerOrThrow(stickerId);
    const pack = await this.findPackOrThrow(sticker.packId);
    const pid = String(pack._id);

    const canView = await this.canUserViewPack(pack, userId);
    const isOwner =
      pack.ownerType === 'space' && pack.spaceId
        ? hasManageSpacePermission(await this.getSpacePerms(pack.spaceId, userId))
        : pack.ownerId === userId;

    if (!canView) {
      return {
        sticker: formatSticker(sticker),
        pack: {
          id: pid,
          ownerId: '',
          ownerType: pack.ownerType,
          spaceId: null,
          name: 'Private Pack',
          description: 'Only the creator can use or save stickers from this pack.',
          coverStickerKey: '',
          coverStickerUrl: '',
          isPublic: false,
          shareCode: null,
          usageCount: 0,
          installCount: 0,
          isSaved: false,
          isOwner: false,
          stickerCount: 0,
          createdAt:
            pack.createdAt instanceof Date ? pack.createdAt.toISOString() : String(pack.createdAt),
          updatedAt:
            pack.updatedAt instanceof Date ? pack.updatedAt.toISOString() : String(pack.updatedAt),
        },
        canUse: false,
        canSavePack: false,
        canSharePack: false,
        isOwner: false,
        isSaved: false,
        isFavorited: false,
      };
    }

    const [stickerCount, savedDoc, favDoc] = await Promise.all([
      getStickersCollection().countDocuments({ packId: pid }),
      getUserSavedStickerPacksCollection().findOne({ userId, packId: pid }),
      getUserFavoriteStickersCollection().findOne({ userId, stickerId: sticker.id }),
    ]);

    return {
      sticker: formatSticker(sticker),
      pack: formatStickerPack(pack, undefined, stickerCount, {
        userId,
        isSaved: Boolean(savedDoc),
        isOwner,
      }),
      canUse: true,
      canSavePack: Boolean(pack.isPublic) && pack.ownerId !== userId,
      canSharePack: Boolean(pack.isPublic),
      isOwner,
      isSaved: Boolean(savedDoc),
      isFavorited: Boolean(favDoc),
    };
  }

  async listFavorites(userId: string): Promise<Array<{
    sticker: StickerDTO;
    pack: { id: string; name: string; isPublic: boolean; shareCode: string | null };
  }>> {
    const favRows = await getUserFavoriteStickersCollection()
      .find({ userId })
      .sort({ createdAt: -1 })
      .limit(120)
      .toArray();
    if (favRows.length === 0) return [];

    const stickerIds = favRows.map((r) => r.stickerId);
    const stickers = await getStickersCollection()
      .find({ id: { $in: stickerIds } })
      .toArray();
    const stickerById = new Map(stickers.map((s) => [s.id, s]));

    const packObjIds = Array.from(new Set(stickers.map((s) => s.packId)))
      .filter((id) => ObjectId.isValid(id))
      .map((id) => new ObjectId(id));
    const packs = await getStickerPacksCollection()
      .find({ _id: { $in: packObjIds } })
      .toArray();
    const packById = new Map(packs.map((p) => [String(p._id), p]));

    const out: Array<{
      sticker: StickerDTO;
      pack: { id: string; name: string; isPublic: boolean; shareCode: string | null };
    }> = [];

    for (const fav of favRows) {
      const st = stickerById.get(fav.stickerId);
      if (!st) continue;
      const pk = packById.get(st.packId);
      if (!pk) continue;
      if (!(await this.canUserViewPack(pk, userId))) continue;
      out.push({
        sticker: formatSticker(st),
        pack: {
          id: String(pk._id),
          name: pk.name,
          isPublic: Boolean(pk.isPublic),
          shareCode: pk.isPublic ? pk.shareCode ?? null : null,
        },
      });
    }
    return out;
  }

  async addFavorite(stickerId: string, userId: string): Promise<{ sticker: StickerDTO }> {
    const sticker = await this.findStickerOrThrow(stickerId);
    const pack = await this.findPackOrThrow(sticker.packId);
    await this.requireCanViewPack(pack, userId);

    await getUserFavoriteStickersCollection().updateOne(
      { userId, stickerId: sticker.id },
      { $setOnInsert: { userId, stickerId: sticker.id, packId: sticker.packId, createdAt: new Date() } },
      { upsert: true }
    );
    return { sticker: formatSticker(sticker) };
  }

  async removeFavorite(stickerId: string, userId: string): Promise<void> {
    await getUserFavoriteStickersCollection().deleteOne({ userId, stickerId });
  }

  async copyStickerToPack(
    stickerId: string,
    userId: string,
    input: { targetPackId?: string; newPackName?: string; newPackIsPublic?: boolean; name?: string }
  ): Promise<{ sticker: StickerDTO; pack: StickerPackDTO }> {
    const source = await this.findStickerOrThrow(stickerId);
    const sourcePack = await this.findPackOrThrow(source.packId);
    await this.requireCanViewPack(sourcePack, userId);

    let destPack: StickerPackDocument;
    if (input.targetPackId) {
      destPack = await this.findPackOrThrow(input.targetPackId);
      await this.requireCanManagePack(destPack, userId);
    } else if (input.newPackName?.trim()) {
      const created = await this.createPack(userId, {
        name: input.newPackName.trim(),
        isPublic: Boolean(input.newPackIsPublic),
      });
      destPack = await this.findPackOrThrow(created.id);
    } else {
      throw new BadRequestError('Provide targetPackId or newPackName', 'validation_error');
    }

    const destPackId = String(destPack._id);
    const existingCount = await getStickersCollection().countDocuments({ packId: destPackId });
    if (existingCount >= MAX_STICKERS_PER_PACK) {
      throw new BadRequestError(
        `Sticker pack has reached the maximum of ${MAX_STICKERS_PER_PACK} stickers`,
        'sticker_limit_reached'
      );
    }

    const scopeId = destPack.ownerType === 'space' ? destPack.spaceId! : destPack.ownerId;
    const destKey = `stickers/${scopeId}/${crypto.randomUUID()}.${source.format}`;
    await this.copyObj(source.fileKey, destKey);

    const sanitizedName =
      (input.name || source.name).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 30) || 'sticker';
    const now = new Date();
    const doc: StickerDocument = {
      _id: new ObjectId(),
      id: crypto.randomUUID(),
      packId: destPackId,
      name: sanitizedName,
      fileKey: destKey,
      fileUrl: computePublicUrl(destKey) || '',
      format: source.format,
      width: source.width,
      height: source.height,
      sizeBytes: source.sizeBytes,
      createdAt: now,
    };

    await getStickersCollection().insertOne(doc as any);
    await getStickerPacksCollection().updateOne(
      { _id: destPack._id },
      {
        $set: {
          updatedAt: now,
          ...(!destPack.coverStickerKey
            ? { coverStickerKey: doc.fileKey, coverStickerUrl: doc.fileUrl }
            : {}),
        },
      }
    );

    const updatedDestPack = await this.findPackOrThrow(destPackId);
    return {
      sticker: formatSticker(doc),
      pack: formatStickerPack(updatedDestPack, undefined, existingCount + 1, {
        userId,
        isOwner: updatedDestPack.ownerId === userId,
      }),
    };
  }

  async searchStickers(
    userId: string,
    query: string,
    limit = 40
  ): Promise<Array<StickerDTO & { packName: string; isPublic: boolean; shareCode: string | null }>> {
    const q = query.trim();
    if (!q) return [];
    const safeLimit = Math.min(Math.max(limit, 1), 60);
    const safeRegex = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');

    const savedIds = await this.getUserSavedPackIds(userId);
    const savedObjIds = Array.from(savedIds)
      .filter((id) => ObjectId.isValid(id))
      .map((id) => new ObjectId(id));

    const visiblePacks = await getStickerPacksCollection()
      .find({
        $or: [
          { ownerId: userId, ownerType: 'user' },
          { isPublic: true },
          ...(savedObjIds.length > 0 ? [{ _id: { $in: savedObjIds }, isPublic: true }] : []),
        ],
      })
      .toArray();

    if (visiblePacks.length === 0) return [];
    const packById = new Map(visiblePacks.map((p) => [String(p._id), p]));
    const matchingPackIds = visiblePacks
      .filter((p) => safeRegex.test(p.name))
      .map((p) => String(p._id));

    const rows = await getStickersCollection()
      .find({
        packId: { $in: Array.from(packById.keys()) },
        $or: [
          { name: safeRegex },
          ...(matchingPackIds.length > 0 ? [{ packId: { $in: matchingPackIds } }] : []),
        ],
      })
      .sort({ createdAt: -1 })
      .limit(safeLimit)
      .toArray();

    return rows.map((row) => {
      const pk = packById.get(row.packId);
      const isPublic = Boolean(pk?.isPublic);
      return {
        ...formatSticker(row),
        packName: pk?.name || 'Sticker Pack',
        isPublic,
        shareCode: isPublic ? pk?.shareCode ?? null : null,
      };
    });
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
      {
        $set: {
          updatedAt: now,
          ...(!pack.coverStickerKey
            ? { coverStickerKey: doc.fileKey, coverStickerUrl: doc.fileUrl }
            : {}),
        },
      }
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
    await getUserFavoriteStickersCollection().deleteMany({ stickerId: deleted.id });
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

    await Promise.all([
      stickersCol.deleteMany({ packId: pid }),
      getStickerPacksCollection().deleteOne({ _id: pack._id }),
      getUserSavedStickerPacksCollection().deleteMany({ packId: pid }),
      getUserFavoriteStickersCollection().deleteMany({ packId: pid }),
    ]);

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
    return this.updatePack(packId, userId, { isPublic: desiredPublic });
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
