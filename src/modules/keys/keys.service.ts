import { z } from 'zod';
import {
  getUserKeysCollection,
  type KyberPreKeyData,
  type OneTimePreKeyData,
  type SignedPreKeyData,
  type UserKeyDocument,
} from '../../db/mongo.js';
import { ConflictError, NotFoundError } from '../../utils/errors.js';
import { env } from '../../config/env.js';
import { getRedisClient } from '../../db/redis.js';

const signedPreKeySchema = z.object({
  id: z.number().int().nonnegative(),
  publicKey: z.string().min(1).max(4096),
  signature: z.string().min(1).max(4096),
});

const oneTimePreKeySchema = z.object({
  id: z.number().int().nonnegative(),
  publicKey: z.string().min(1).max(4096),
});

const kyberPreKeySchema = z.object({
  id: z.number().int().nonnegative(),
  publicKey: z.string().min(1).max(8192),
  signature: z.string().min(1).max(4096),
});

export const publishKeysBodySchema = z.object({
  deviceId: z.string().min(1).max(128),
  identityPublicKey: z.string().min(1).max(4096),
  signedPreKey: signedPreKeySchema,
  oneTimePreKeys: z.array(oneTimePreKeySchema).min(1).max(100),
  kyberPreKey: kyberPreKeySchema,
  registrationId: z.number().int().positive(),
});

export const replenishKeysBodySchema = z.object({
  deviceId: z.string().min(1).max(128),
  oneTimePreKeys: z.array(oneTimePreKeySchema).min(1).max(100),
  // Optional fields tolerated so clients can reuse publish payload shape
  identityPublicKey: z.string().min(1).max(4096).optional(),
  signedPreKey: signedPreKeySchema.optional(),
  kyberPreKey: kyberPreKeySchema.optional(),
  registrationId: z.number().int().positive().optional(),
});

export const consumePreKeyBodySchema = z.object({
  preKeyId: z.number().int().nonnegative(),
});

export const keyStatusBodySchema = z.object({
  userIds: z.array(z.string().min(1)).max(500),
});

export type PublishKeysInput = z.infer<typeof publishKeysBodySchema>;
export type ReplenishKeysInput = z.infer<typeof replenishKeysBodySchema>;

export interface PublicDeviceKeyBundle {
  deviceId: string;
  identityPublicKey: string;
  signedPreKey: SignedPreKeyData;
  oneTimePreKeys: OneTimePreKeyData[];
  kyberPreKey: KyberPreKeyData;
  registrationId: number;
}

const PREKEY_FETCH_SLICE_LIMIT = 10;

export interface RegisteredDeviceSummary {
  deviceId: string;
  registrationId: number;
  identityPublicKey: string;
  preKeyCount: number;
  createdAt: string;
  updatedAt: string;
}

export class KeysService {
  private async emitDeviceEvent(
    wsType: 'device_added' | 'device_removed',
    streamType: 'keys.device_added' | 'keys.device_removed',
    payload: Record<string, unknown>
  ): Promise<void> {
    try {
      const redis = getRedisClient();
      const userId = String(payload.userId || '');
      if (userId) {
        await redis.publish(
          `ws:user:${userId}`,
          JSON.stringify({ type: wsType, payload })
        );
      }
      await redis.xadd(
        env.EVENTS_STREAM,
        '*',
        'type',
        streamType,
        'payload',
        JSON.stringify(payload)
      );
    } catch {
      // Non-fatal if Redis is unavailable during unit tests
    }
  }

  private dedupePreKeys(keys: OneTimePreKeyData[]): OneTimePreKeyData[] {
    const seen = new Set<number>();
    const unique: OneTimePreKeyData[] = [];
    for (const item of keys) {
      if (!seen.has(item.id)) {
        seen.add(item.id);
        unique.push({ id: item.id, publicKey: item.publicKey });
      }
    }
    return unique;
  }

  /**
   * Idempotently upserts a user device's Signal/PQXDH public key bundle.
   */
  async publishKeys(userId: string, input: PublishKeysInput): Promise<void> {
    const col = getUserKeysCollection();
    const now = new Date();
    const dedupedPreKeys = this.dedupePreKeys(input.oneTimePreKeys);

    const res = await col.updateOne(
      { userId, deviceId: input.deviceId },
      {
        $set: {
          identityPublicKey: input.identityPublicKey,
          signedPreKey: input.signedPreKey,
          oneTimePreKeys: dedupedPreKeys,
          kyberPreKey: input.kyberPreKey,
          registrationId: input.registrationId,
          updatedAt: now,
        },
        $setOnInsert: {
          userId,
          deviceId: input.deviceId,
          createdAt: now,
        },
      },
      { upsert: true }
    );

    if (res.upsertedCount > 0) {
      await this.emitDeviceEvent('device_added', 'keys.device_added', {
        userId,
        deviceId: input.deviceId,
        identityPublicKey: input.identityPublicKey,
        registrationId: input.registrationId,
        createdAt: now.toISOString(),
      });
    }
  }

  /**
   * Returns all published device bundles for a target user, capped at 10 one-time prekeys per device.
   */
  async getKeysForUser(userId: string): Promise<{ devices: PublicDeviceKeyBundle[] }> {
    const col = getUserKeysCollection();
    const docs = await col.find({ userId }).sort({ createdAt: 1 }).toArray();

    const devices: PublicDeviceKeyBundle[] = docs.map((doc: UserKeyDocument) => ({
      deviceId: doc.deviceId,
      identityPublicKey: doc.identityPublicKey,
      signedPreKey: doc.signedPreKey,
      oneTimePreKeys: (doc.oneTimePreKeys || []).slice(0, PREKEY_FETCH_SLICE_LIMIT),
      kyberPreKey: doc.kyberPreKey,
      registrationId: doc.registrationId,
    }));

    return { devices };
  }

  /**
   * Atomically removes a single one-time prekey from a target device's pool.
   * Ensures concurrent consumers racing on the same preKeyId cannot both claim it.
   */
  async consumePreKey(userId: string, deviceId: string, preKeyId: number): Promise<void> {
    const col = getUserKeysCollection();
    const updated = await col.findOneAndUpdate(
      {
        userId,
        deviceId,
        'oneTimePreKeys.id': preKeyId,
      },
      {
        $pull: { oneTimePreKeys: { id: preKeyId } },
        $set: { updatedAt: new Date() },
      },
      { returnDocument: 'before' }
    );

    if (!updated) {
      const deviceExists = await col.findOne(
        { userId, deviceId },
        { projection: { _id: 1 } }
      );
      if (!deviceExists) {
        throw new NotFoundError('Device key bundle not found', 'key_bundle_not_found');
      }
      throw new ConflictError('One-time prekey already consumed', 'prekey_already_consumed');
    }
  }

  /**
   * Appends additional one-time prekeys to an existing device bundle without overwriting existing keys.
   */
  async replenishKeys(userId: string, input: ReplenishKeysInput): Promise<void> {
    const col = getUserKeysCollection();
    const existing = await col.findOne({ userId, deviceId: input.deviceId });
    if (!existing) {
      throw new NotFoundError('Device key bundle not found', 'key_bundle_not_found');
    }

    const existingIds = new Set((existing.oneTimePreKeys || []).map((k) => k.id));
    const toAppend = this.dedupePreKeys(input.oneTimePreKeys).filter(
      (k) => !existingIds.has(k.id)
    );

    if (toAppend.length === 0) {
      return;
    }

    await col.updateOne(
      { userId, deviceId: input.deviceId },
      {
        $push: {
          oneTimePreKeys: {
            $each: toAppend,
          },
        },
        $set: { updatedAt: new Date() },
      }
    );
  }

  /**
   * Lists the caller's registered E2E devices with key pool counts and timestamps.
   */
  async listOwnDevices(
    userId: string
  ): Promise<{ devices: RegisteredDeviceSummary[] }> {
    const col = getUserKeysCollection();
    const docs = await col.find({ userId }).sort({ createdAt: 1 }).toArray();
    return {
      devices: docs.map((doc: UserKeyDocument) => ({
        deviceId: doc.deviceId,
        registrationId: doc.registrationId,
        identityPublicKey: doc.identityPublicKey,
        preKeyCount: (doc.oneTimePreKeys || []).length,
        createdAt: doc.createdAt.toISOString(),
        updatedAt: doc.updatedAt.toISOString(),
      })),
    };
  }

  /**
   * Unlinks and removes a registered E2E device bundle for the authenticated user.
   */
  async removeDevice(userId: string, deviceId: string): Promise<void> {
    const col = getUserKeysCollection();
    const deleted = await col.deleteOne({ userId, deviceId });
    if (deleted.deletedCount === 0) {
      throw new NotFoundError('Device key bundle not found', 'key_bundle_not_found');
    }

    await this.emitDeviceEvent('device_removed', 'keys.device_removed', {
      userId,
      deviceId,
      removedAt: new Date().toISOString(),
    });
  }

  /**
   * Returns a map of userId -> boolean indicating whether each user has at least one published E2E device bundle.
   */
  async getKeyStatusForUsers(userIds: string[]): Promise<{ status: Record<string, boolean> }> {
    const unique = Array.from(new Set(userIds.filter(Boolean)));
    const status: Record<string, boolean> = {};
    for (const uid of unique) {
      status[uid] = false;
    }
    if (unique.length === 0) {
      return { status };
    }

    const col = getUserKeysCollection();
    const docs = await col
      .find({ userId: { $in: unique } }, { projection: { userId: 1 } })
      .toArray();

    for (const doc of docs) {
      if (doc.userId) {
        status[doc.userId] = true;
      }
    }

    return { status };
  }
}

export const defaultKeysService = new KeysService();
