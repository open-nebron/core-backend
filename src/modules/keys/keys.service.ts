import { z } from 'zod';
import {
  getUserKeysCollection,
  type KyberPreKeyData,
  type OneTimePreKeyData,
  type SignedPreKeyData,
  type UserKeyDocument,
} from '../../db/mongo.js';
import { ConflictError, NotFoundError } from '../../utils/errors.js';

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

export class KeysService {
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

    await col.updateOne(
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
}

export const defaultKeysService = new KeysService();
