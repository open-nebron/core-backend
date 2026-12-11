import { z } from 'zod';
import {
  validateAbout,
  validateBio,
  validateDob,
  validateLanguage,
  validateNameField,
} from './validate.js';
import { sanitizeBio, sanitizeName } from '../../utils/sanitizer.js';

export function isValidDobAtLeast13(dobStr: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dobStr)) {
    return false;
  }

  const [y, m, d] = dobStr.split('-').map(Number);
  const dob = new Date(Date.UTC(y, m - 1, d));

  // Check valid calendar date
  if (
    dob.getUTCFullYear() !== y ||
    dob.getUTCMonth() !== m - 1 ||
    dob.getUTCDate() !== d
  ) {
    return false;
  }

  const now = new Date();
  const currentUtcYear = now.getUTCFullYear();
  const currentUtcMonth = now.getUTCMonth();
  const currentUtcDate = now.getUTCDate();

  // Exactly 13 years ago today
  const minEligibleDob = new Date(Date.UTC(currentUtcYear - 13, currentUtcMonth, currentUtcDate));
  // Not older than 120 years
  const maxReasonableDob = new Date(Date.UTC(currentUtcYear - 120, currentUtcMonth, currentUtcDate));

  return dob <= minEligibleDob && dob >= maxReasonableDob;
}

export const patchMeSchema = z
  .object({
    name: z
      .string()
      .superRefine((val, ctx) => {
        try {
          validateNameField(val);
        } catch (err: any) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: err.message });
        }
      })
      .transform(sanitizeName)
      .optional(),
    dateOfBirth: z
      .string()
      .superRefine((val, ctx) => {
        try {
          validateDob(val);
        } catch (err: any) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: err.message });
        }
      })
      .optional(),
    about: z
      .string()
      .superRefine((val, ctx) => {
        try {
          validateAbout(val);
        } catch (err: any) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: err.message });
        }
      })
      .transform(sanitizeBio)
      .optional(),
    bio: z
      .string()
      .superRefine((val, ctx) => {
        try {
          validateBio(val);
        } catch (err: any) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: err.message });
        }
      })
      .transform(sanitizeBio)
      .optional(),
    link: z
      .union([z.string(), z.null()])
      .superRefine((val, ctx) => {
        if (val === null || val === undefined) return;
        const trimmed = val.trim();
        if (trimmed === '') return;
        if (trimmed.length > 200) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Link must not exceed 200 characters' });
          return;
        }
        try {
          const parsed = new URL(trimmed);
          if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Link must use http:// or https://' });
          }
        } catch {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Link must be a valid URL' });
        }
      })
      .transform((val) => {
        if (val === null) return null;
        const trimmed = val.trim();
        return trimmed === '' ? null : trimmed;
      })
      .optional(),
    language: z
      .string()
      .superRefine((val, ctx) => {
        try {
          validateLanguage(val);
        } catch (err: any) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: err.message });
        }
      })
      .transform((val) => val.trim().toLowerCase())
      .optional(),
    theme: z.enum(['light', 'dark', 'system']).optional(),
    messageRequestPolicy: z.enum(['everyone', 'known', 'nobody']).optional(),
    isPrivate: z.boolean().optional(),
    enableCreatorStudio: z.boolean().optional(),
    presenceVisibility: z.enum(['everyone', 'followers', 'mutuals', 'nobody']).optional(),
    focus_auto_reply: z.string().max(300).nullable().optional(),
    focus_auto_reply_enabled: z.boolean().optional(),
  })
  .strict()
  .refine(
    (data) =>
      data.name !== undefined ||
      data.dateOfBirth !== undefined ||
      data.about !== undefined ||
      data.bio !== undefined ||
      data.link !== undefined ||
      data.language !== undefined ||
      data.theme !== undefined ||
      data.messageRequestPolicy !== undefined ||
      data.isPrivate !== undefined ||
      data.enableCreatorStudio !== undefined ||
      data.presenceVisibility !== undefined ||
      data.focus_auto_reply !== undefined ||
      data.focus_auto_reply_enabled !== undefined,
    {
      message:
        'At least one field (name, dateOfBirth, about, bio, link, language, theme, messageRequestPolicy, isPrivate, enableCreatorStudio, presenceVisibility, focus_auto_reply, focus_auto_reply_enabled) must be provided',
    }
  );

export type PatchMeInput = z.infer<typeof patchMeSchema>;

export const patchUsernameSchema = z.object({
  username: z.string().min(1, 'Username is required'),
});

export type PatchUsernameInput = z.infer<typeof patchUsernameSchema>;

export const checkUsernameQuerySchema = z.object({
  username: z.string().min(1, 'Username query parameter is required'),
});

export type CheckUsernameQuery = z.infer<typeof checkUsernameQuerySchema>;

export const uploadUrlSchema = z.object({
  contentType: z.enum(['image/jpeg', 'image/png', 'image/webp']),
  contentLength: z.number().int().positive('Content length must be a positive integer'),
});

export type UploadUrlInput = z.infer<typeof uploadUrlSchema>;

export const confirmUploadSchema = z.object({
  objectKey: z.string().min(1, 'objectKey is required'),
});

export type ConfirmUploadInput = z.infer<typeof confirmUploadSchema>;

export const patchPrivacySchema = z
  .object({
    showOnlineStatus: z.enum(['everyone', 'contacts', 'nobody']).optional(),
    showLastSeen: z.enum(['everyone', 'contacts', 'nobody']).optional(),
    sendReadReceipts: z.boolean().optional(),
  })
  .strict()
  .refine(
    (data) =>
      data.showOnlineStatus !== undefined ||
      data.showLastSeen !== undefined ||
      data.sendReadReceipts !== undefined,
    {
      message: 'At least one privacy setting must be provided',
    }
  );

export type PatchPrivacyInput = z.infer<typeof patchPrivacySchema>;
