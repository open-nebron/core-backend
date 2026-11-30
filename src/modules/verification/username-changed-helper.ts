/**
 * Placeholder helper noting username change semantics for verification.
 *
 * Verification state (`verified`, `verifiedAt`, `verifiedBy`, `verificationCategory`)
 * is bound strictly to `userId` in `profiles`. If a future version introduces
 * `username_changed` events, verified status must be preserved without resetting
 * or re-reviewing the badge.
 */
export function preserveVerificationOnUsernameChange(userId: string): {
  userId: string;
  preserveVerified: true;
} {
  return { userId, preserveVerified: true };
}
