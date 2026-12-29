import { createRemoteJWKSet, jwtVerify } from 'jose';
import {
  getProfilesCollection,
  type ConnectedSocialAccount,
  type SocialConnectionProvider,
} from '../../db/mongo.js';
import { getRedisClient } from '../../db/redis.js';
import { env } from '../../config/env.js';
import { BadRequestError, UnauthorizedError } from '../../utils/errors.js';

export const ALLOWED_PROVIDERS: SocialConnectionProvider[] = [
  'spotify',
  'steam',
  'youtube',
  'github',
  'facebook',
  'x',
  'linkedin',
];

const ZENUXS_ISSUER = (process.env.ZENUXS_AUTH_ISSUER || 'https://api.auth.zenuxs.in').replace(
  /\/+$/,
  ''
);
const ZENUXS_JWKS_URL =
  process.env.ZENUXS_AUTH_JWKS_URL || `${ZENUXS_ISSUER}/.well-known/jwks.json`;

let cachedJwks: ReturnType<typeof createRemoteJWKSet> | null = null;

function getZenuxsJwks() {
  if (!cachedJwks) {
    cachedJwks = createRemoteJWKSet(new URL(ZENUXS_JWKS_URL));
  }
  return cachedJwks;
}

function safeHttpsUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

export function normalizeProvider(raw: unknown): SocialConnectionProvider | null {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'twitter') return 'x';
  if ((ALLOWED_PROVIDERS as string[]).includes(s)) {
    return s as SocialConnectionProvider;
  }
  return null;
}

export async function verifyZenuxsSocialProof(
  proof: string,
  options?: {
    jwksOverride?: Parameters<typeof jwtVerify>[1];
    issuer?: string;
    allowMock?: boolean;
    userId?: string;
  }
): Promise<{ account: ConnectedSocialAccount; jti?: string }> {
  if (!proof || typeof proof !== 'string' || proof.length > 4096) {
    throw new BadRequestError('Invalid connection proof token', 'invalid_proof');
  }

  let payload: Record<string, unknown>;
  try {
    const keyOrSet = options?.jwksOverride ?? getZenuxsJwks();
    const verified = await jwtVerify(proof, keyOrSet as never, {
      algorithms: ['RS256'],
      issuer: options?.issuer ?? ZENUXS_ISSUER,
      audience: 'nebron-connections',
    });
    payload = verified.payload as Record<string, unknown>;
  } catch {
    throw new UnauthorizedError('Social connection signature verification failed');
  }

  if (payload.typ !== 'zenuxs_social_proof' || payload.verified !== true) {
    throw new BadRequestError('Invalid social proof claim type', 'invalid_proof_type');
  }

  const allowMock = options?.allowMock ?? env.NODE_ENV !== 'production';
  if (payload.isMock === true && !allowMock) {
    throw new BadRequestError('Mock social connections are not allowed in production', 'mock_proof_rejected');
  }

  const provider = normalizeProvider(payload.provider);
  if (!provider) {
    throw new BadRequestError('Unsupported social provider', 'unsupported_provider');
  }

  if ((provider === 'spotify' || provider === 'steam') &&
      (!options?.userId || payload.sub !== options.userId || typeof payload.jti !== 'string' || !payload.jti)) {
    throw new BadRequestError('Start this connection from your own account', 'activity_account_mismatch');
  }

  const username = String(payload.username || '').trim().slice(0, 100);
  if (!username) {
    throw new BadRequestError('Missing verified username in proof', 'invalid_proof_username');
  }

  const countLabel: ConnectedSocialAccount['countLabel'] =
    provider === 'youtube'
      ? 'subscribers'
      : provider === 'linkedin'
        ? 'connections'
        : 'followers';

  const rawCount = payload.count;
  const count =
    typeof rawCount === 'number' && Number.isFinite(rawCount) && rawCount >= 0
      ? Math.floor(rawCount)
      : null;

  const nowIso = new Date().toISOString();
  return {
    jti: typeof payload.jti === 'string' ? payload.jti : undefined,
    account: {
      provider,
      externalId: String(payload.externalId || username).slice(0, 128),
      username,
      name: typeof payload.name === 'string' && payload.name.trim() ? payload.name.trim().slice(0, 120) : username,
      avatar: safeHttpsUrl(payload.avatar),
      count,
      countLabel,
      profileUrl: safeHttpsUrl(payload.profileUrl),
      verified: true,
      connectedAt: nowIso,
      verifiedAt: nowIso,
    },
  };
}

export async function consumeProofJti(jti?: string): Promise<void> {
  if (!jti) return;
  try {
    const redis = getRedisClient();
    const ok = await redis.set(`conn:jti:${jti}`, '1', 'EX', 600, 'NX');
    if (ok !== 'OK') {
      throw new BadRequestError('This connection proof has already been used', 'proof_replayed');
    }
  } catch (err) {
    if (err instanceof BadRequestError) throw err;
    // Allow gracefully if Redis is momentarily unreachable in dev
  }
}

export async function listUserConnections(userId: string): Promise<ConnectedSocialAccount[]> {
  const doc = await getProfilesCollection().findOne(
    { userId },
    { projection: { connectedAccounts: 1 } }
  );
  return Array.isArray(doc?.connectedAccounts) ? doc.connectedAccounts : [];
}

export async function upsertUserConnection(
  userId: string,
  account: ConnectedSocialAccount
): Promise<ConnectedSocialAccount[]> {
  const col = getProfilesCollection();
  const existing = await col.findOne({ userId }, { projection: { connectedAccounts: 1 } });
  const current = Array.isArray(existing?.connectedAccounts) ? existing.connectedAccounts : [];
  const prior = current.find((c) => c.provider === account.provider);
  const merged: ConnectedSocialAccount = {
    ...account,
    connectedAt: prior?.connectedAt || account.connectedAt,
  };
  const next = [...current.filter((c) => c.provider !== account.provider), merged];
  await col.updateOne(
    { userId },
    { $set: { connectedAccounts: next, updatedAt: new Date() } }
  );
  return next;
}

export async function removeUserConnection(
  userId: string,
  provider: SocialConnectionProvider
): Promise<ConnectedSocialAccount[]> {
  const col = getProfilesCollection();
  const existing = await col.findOne({ userId }, { projection: { connectedAccounts: 1 } });
  const current = Array.isArray(existing?.connectedAccounts) ? existing.connectedAccounts : [];
  const next = current.filter((c) => c.provider !== provider);
  await col.updateOne(
    { userId },
    { $set: { connectedAccounts: next, updatedAt: new Date() } }
  );
  return next;
}
