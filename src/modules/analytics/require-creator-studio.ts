import type { FastifyReply, FastifyRequest } from 'fastify';
import { getProfilesCollection } from '../../db/mongo.js';
import { ForbiddenError, UnauthorizedError } from '../../utils/errors.js';

/**
 * Ensures the authenticated user has a public account with Creator Studio opted-in.
 * Enforces `403 private_account_no_analytics` for private accounts and
 * `403 creator_studio_disabled` when `enableCreatorStudio` is false/unset.
 */
export async function requireCreatorStudio(
  request: FastifyRequest,
  _reply: FastifyReply
): Promise<void> {
  const userId = request.user?.userId;
  if (!userId) {
    throw new UnauthorizedError();
  }

  const profile = await getProfilesCollection().findOne(
    { userId },
    { projection: { isPrivate: 1, enableCreatorStudio: 1 } }
  );

  if (!profile) {
    throw new ForbiddenError('Enable Creator Studio in settings to access analytics', 'creator_studio_disabled');
  }

  if (profile.isPrivate) {
    throw new ForbiddenError(
      'Creator Studio is only available for public accounts',
      'private_account_no_analytics'
    );
  }

  if (!profile.enableCreatorStudio) {
    throw new ForbiddenError(
      'Enable Creator Studio in settings to access analytics',
      'creator_studio_disabled'
    );
  }
}
