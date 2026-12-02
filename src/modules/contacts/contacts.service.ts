import crypto from 'node:crypto';
import { ObjectId } from 'mongodb';
import Papa from 'papaparse';
import { z } from 'zod';
import { env, getWebPublicUrl } from '../../config/env.js';
import {
  getContactsUploadsCollection,
  getFollowsCollection,
  getInvitesCollection,
  getProfilesCollection,
  getReferralsCollection,
  type ContactsUploadDocument,
  type InviteDocument,
} from '../../db/mongo.js';
import { getBlockedUserIds } from '../social/block-filter.js';
import { computePublicUrl } from '../../lib/r2.js';
import {
  BadRequestError,
  ConflictError,
  NotFoundError,
} from '../../utils/errors.js';

export const MAX_CONTACT_CSV_BYTES = 5 * 1024 * 1024; // 5 MB
export const MAX_CONTACTS_COUNT = 5000;
const UPLOAD_AUDIT_TTL_DAYS = 30;
const INVITE_TTL_DAYS = 30;
const INVITE_CODE_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

export const inviteRequestSchema = z.object({
  emails: z.array(z.string().trim().min(3).max(320)).min(1).max(100),
});

export interface ParsedContactRow {
  name: string;
  email: string | null;
  phone: string | null;
}

export interface MatchedContactUser {
  userId: string;
  username: string;
  name: string | null;
  avatarUrl: string | null;
  verified: boolean;
  isFollowing: boolean;
}

export interface ContactUploadResult {
  totalParsed: number;
  matched: MatchedContactUser[];
  unmatchedEmails: string[];
  uploadedAt: string;
}

export interface InviteDTO {
  id: string;
  email: string;
  status: 'pending' | 'accepted' | 'expired';
  inviteCode: string;
  acceptedByUserId: string | null;
  acceptedAt: string | null;
  expiresAt: string;
  createdAt: string;
}

export function normalizeContactEmail(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed.length > 320) return null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(trimmed)) return null;
  return trimmed;
}

export function normalizeContactPhone(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const hasPlus = trimmed.startsWith('+');
  const digits = trimmed.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) return null;
  return hasPlus ? `+${digits}` : digits;
}

export function hashContactIdentifier(normalized: string, salt = env.SERVER_HASH_SALT): string {
  return crypto
    .createHash('sha256')
    .update(`${normalized.trim().toLowerCase()}${salt}`, 'utf8')
    .digest('hex');
}

function deriveInviteEncKey(): Buffer {
  const secret = env.CONTACT_INVITE_ENC_KEY?.trim() || `${env.INTERNAL_TOKEN}:${env.SERVER_HASH_SALT}`;
  return crypto.createHash('sha256').update(secret, 'utf8').digest();
}

export function encryptInviteEmail(plaintext: string): string {
  const key = deriveInviteEncKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
}

export function decryptInviteEmail(payload: string): string {
  try {
    const parts = payload.split(':');
    if (parts.length !== 3) return '';
    const [ivB64, tagB64, encB64] = parts;
    const key = deriveInviteEncKey();
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      key,
      Buffer.from(ivB64, 'base64')
    );
    decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(encB64, 'base64')),
      decipher.final(),
    ]);
    return decrypted.toString('utf8');
  } catch {
    return '';
  }
}

export function generateInviteCode(length = 16): string {
  let out = '';
  for (let i = 0; i < length; i++) {
    out += INVITE_CODE_CHARS[crypto.randomInt(INVITE_CODE_CHARS.length)];
  }
  return out;
}

function pickFieldValue(row: Record<string, unknown>, candidates: string[]): string {
  for (const key of candidates) {
    const v = row[key];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

export function parseContactsCsv(csvText: string): ParsedContactRow[] {
  if (!csvText || !csvText.trim() || csvText.includes('\0')) {
    throw new BadRequestError('Invalid or empty CSV file', 'invalid_csv');
  }

  const parsed = Papa.parse<Record<string, unknown>>(csvText, {
    header: true,
    skipEmptyLines: 'greedy',
    transformHeader: (h) => h.trim().toLowerCase(),
  });

  const fields = parsed.meta.fields || [];
  const emailHeaders = ['email', 'e-mail', 'email address', 'e-mail 1 - value', 'mail'];
  const phoneHeaders = ['phone', 'phone number', 'mobile', 'phone 1 - value', 'telephone'];
  const nameHeaders = ['name', 'full name', 'given name', 'first name'];

  const hasRecognizedHeader = fields.some(
    (f) => emailHeaders.includes(f) || phoneHeaders.includes(f) || nameHeaders.includes(f)
  );
  if (!hasRecognizedHeader) {
    throw new BadRequestError(
      'CSV must include header columns such as name, email, or phone',
      'invalid_csv'
    );
  }

  if (parsed.errors.length > 0 && parsed.data.length === 0) {
    throw new BadRequestError('Malformed CSV content', 'invalid_csv');
  }

  if (parsed.data.length > MAX_CONTACTS_COUNT) {
    throw new BadRequestError(
      `CSV exceeds maximum allowed ${MAX_CONTACTS_COUNT} contacts`,
      'too_many_contacts'
    );
  }

  const rows: ParsedContactRow[] = [];
  for (const rawRow of parsed.data) {
    const rawEmail = pickFieldValue(rawRow, emailHeaders);
    const rawPhone = pickFieldValue(rawRow, phoneHeaders);
    const name =
      pickFieldValue(rawRow, nameHeaders) ||
      [rawRow['first name'], rawRow['last name']]
        .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        .join(' ')
        .trim();

    const email = normalizeContactEmail(rawEmail);
    const phone = normalizeContactPhone(rawPhone);
    if (!email && !phone) continue;

    rows.push({ name, email, phone });
  }

  return rows;
}

export class ContactsService {
  constructor(
    private readonly deps: {
      resendApiKey?: string;
      fetchImpl?: typeof globalThis.fetch;
    } = {}
  ) {}

  private get fetchFn(): typeof globalThis.fetch {
    return this.deps.fetchImpl ?? globalThis.fetch;
  }

  async uploadContactsCsv(userId: string, csvBuffer: Buffer): Promise<ContactUploadResult> {
    if (!csvBuffer || csvBuffer.length === 0) {
      throw new BadRequestError('Uploaded CSV file is empty', 'invalid_csv');
    }
    if (csvBuffer.length > MAX_CONTACT_CSV_BYTES) {
      throw new BadRequestError('CSV file must not exceed 5MB', 'file_too_large');
    }

    const csvText = csvBuffer.toString('utf8');
    const parsedRows = parseContactsCsv(csvText);

    const uniqueEmails = Array.from(
      new Set(parsedRows.map((r) => r.email).filter((e): e is string => Boolean(e)))
    );
    const uniquePhones = Array.from(
      new Set(parsedRows.map((r) => r.phone).filter((p): p is string => Boolean(p)))
    );

    const emailByHash = new Map<string, string>();
    for (const email of uniqueEmails) {
      emailByHash.set(hashContactIdentifier(email), email);
    }
    const phoneHashes = Array.from(new Set(uniquePhones.map((p) => hashContactIdentifier(p))));

    const matchedUserIds = new Set<string>();
    const matchedEmailHashes = new Set<string>();

    // Match emails against auth-service internal lookup
    if (emailByHash.size > 0) {
      const authBase = env.AUTH_SERVICE_URL.replace(/\/+$/, '');
      const authRes = await this.fetchFn(`${authBase}/internal/users/by-email-hash`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-internal-token': env.INTERNAL_TOKEN,
        },
        body: JSON.stringify({ hashes: Array.from(emailByHash.keys()) }),
        signal: AbortSignal.timeout(5000),
      });

      if (authRes.ok) {
        const authData = (await authRes.json()) as {
          users?: Array<{ userId: string; emailHash?: string }>;
        };
        for (const u of authData.users || []) {
          if (u.emailHash) matchedEmailHashes.add(u.emailHash);
          if (u.userId && u.userId !== userId) {
            matchedUserIds.add(u.userId);
          }
        }
      }
    }

    // Match phones against core profiles phone_hash (when stored)
    if (phoneHashes.length > 0) {
      const phoneMatches = await getProfilesCollection()
        .find({ phone_hash: { $in: phoneHashes } }, { projection: { userId: 1 } })
        .toArray();
      for (const p of phoneMatches) {
        if (p.userId && p.userId !== userId) {
          matchedUserIds.add(p.userId);
        }
      }
    }

    let matched: MatchedContactUser[] = [];
    if (matchedUserIds.size > 0) {
      const candidateIds = Array.from(matchedUserIds);
      const blockedIds = await getBlockedUserIds(userId);
      const visibleIds = candidateIds.filter((id) => !blockedIds.has(id));
      if (visibleIds.length > 0) {
        const [profiles, followDocs] = await Promise.all([
          getProfilesCollection()
            .find({ userId: { $in: visibleIds }, isBanned: { $ne: true } })
            .toArray(),
          getFollowsCollection()
            .find({ followerId: userId, followingId: { $in: visibleIds } })
            .toArray(),
        ]);

        const followingSet = new Set(followDocs.map((f) => f.followingId));
        matched = profiles.map((p) => ({
          userId: p.userId,
          username: p.username,
          name: p.name ?? null,
          avatarUrl: computePublicUrl(p.avatarKey, p.updatedAt),
          verified: Boolean(p.verified),
          isFollowing: followingSet.has(p.userId),
        }));
      }
    }

    const callerProfile = await getProfilesCollection().findOne({ userId });
    const callerEmail = callerProfile?.email ? normalizeContactEmail(callerProfile.email) : null;

    const unmatchedEmails: string[] = [];
    for (const [hash, email] of emailByHash.entries()) {
      if (!matchedEmailHashes.has(hash) && email !== callerEmail) {
        unmatchedEmails.push(email);
      }
    }

    const now = new Date();
    const expiresAt = new Date(now.getTime() + UPLOAD_AUDIT_TTL_DAYS * 86400 * 1000);
    const allHashesSorted = [...Array.from(emailByHash.keys()), ...phoneHashes].sort();
    const contactsHash = crypto
      .createHash('sha256')
      .update(allHashesSorted.join(','), 'utf8')
      .digest('hex');

    const uploadDoc: ContactsUploadDocument = {
      _id: new ObjectId(),
      userId,
      uploadedAt: now,
      contactCount: parsedRows.length,
      matchedCount: matched.length,
      contactsHash,
      expiresAt,
    };

    await getContactsUploadsCollection().insertOne(uploadDoc as any);

    return {
      totalParsed: parsedRows.length,
      matched,
      unmatchedEmails,
      uploadedAt: now.toISOString(),
    };
  }

  private async sendInviteEmail(params: {
    to: string;
    inviterLabel: string;
    inviteUrl: string;
  }): Promise<boolean> {
    const apiKey = this.deps.resendApiKey !== undefined ? this.deps.resendApiKey : env.RESEND_API_KEY;
    if (!apiKey || !apiKey.trim()) {
      console.warn(`[Contacts] RESEND_API_KEY not configured; skipping invite email to ${params.to}`);
      return true;
    }

    try {
      const res = await this.fetchFn('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: 'Nebron Invites <invites@nebron.com>',
          to: [params.to],
          subject: `${params.inviterLabel} invited you to join Nebron`,
          text: `${params.inviterLabel} invited you to Nebron!\n\nJoin using your personal invite link: ${params.inviteUrl}\n`,
        }),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  async sendInvites(
    userId: string,
    rawEmails: string[]
  ): Promise<{ sent: number; failed: string[]; invites: InviteDTO[] }> {
    const uniqueEmails = Array.from(
      new Set(
        rawEmails
          .map((e) => normalizeContactEmail(e))
          .filter((e): e is string => Boolean(e))
      )
    );

    if (uniqueEmails.length === 0) {
      throw new BadRequestError('No valid email addresses provided', 'validation_error');
    }

    const inviterProfile = await getProfilesCollection().findOne({ userId });
    const inviterLabel = inviterProfile?.name || (inviterProfile?.username ? `@${inviterProfile.username}` : 'A friend');
    const webBase = getWebPublicUrl();

    const invitesCol = getInvitesCollection();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + INVITE_TTL_DAYS * 86400 * 1000);

    let sent = 0;
    const failed: string[] = [];
    const createdInvites: InviteDTO[] = [];

    for (const email of uniqueEmails) {
      const inviteCode = generateInviteCode(16);
      const inviteUrl = `${webBase}/register?invite=${inviteCode}`;
      const ok = await this.sendInviteEmail({ to: email, inviterLabel, inviteUrl });
      if (!ok) {
        failed.push(email);
        continue;
      }

      const doc: InviteDocument = {
        _id: new ObjectId(),
        inviterId: userId,
        email: hashContactIdentifier(email),
        emailPlain: encryptInviteEmail(email),
        status: 'pending',
        inviteCode,
        acceptedByUserId: null,
        acceptedAt: null,
        expiresAt,
        createdAt: now,
      };

      await invitesCol.insertOne(doc as any);
      sent += 1;
      createdInvites.push({
        id: String(doc._id),
        email,
        status: doc.status,
        inviteCode: doc.inviteCode,
        acceptedByUserId: null,
        acceptedAt: null,
        expiresAt: doc.expiresAt.toISOString(),
        createdAt: doc.createdAt.toISOString(),
      });
    }

    return { sent, failed, invites: createdInvites };
  }

  async listInvites(userId: string): Promise<InviteDTO[]> {
    const now = new Date();
    const invitesCol = getInvitesCollection();
    const rows = await invitesCol
      .find({ inviterId: userId })
      .sort({ createdAt: -1 })
      .limit(200)
      .toArray();

    return rows.map((row) => {
      const isExpired =
        row.status === 'pending' &&
        row.expiresAt instanceof Date &&
        row.expiresAt.getTime() < now.getTime();
      return {
        id: String(row._id),
        email: decryptInviteEmail(row.emailPlain),
        status: isExpired ? 'expired' : row.status,
        inviteCode: row.inviteCode,
        acceptedByUserId: row.acceptedByUserId ?? null,
        acceptedAt: row.acceptedAt instanceof Date ? row.acceptedAt.toISOString() : null,
        expiresAt: row.expiresAt instanceof Date ? row.expiresAt.toISOString() : String(row.expiresAt),
        createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt),
      };
    });
  }

  async getLatestUpload(
    userId: string
  ): Promise<{ lastUploadedAt: string | null; contactCount: number; matchedCount: number }> {
    const latest = await getContactsUploadsCollection()
      .find({ userId })
      .sort({ uploadedAt: -1 })
      .limit(1)
      .next();

    if (!latest) {
      return { lastUploadedAt: null, contactCount: 0, matchedCount: 0 };
    }

    return {
      lastUploadedAt:
        latest.uploadedAt instanceof Date ? latest.uploadedAt.toISOString() : String(latest.uploadedAt),
      contactCount: latest.contactCount,
      matchedCount: latest.matchedCount,
    };
  }

  async acceptInvite(userId: string, code: string): Promise<void> {
    const cleanCode = code.trim();
    if (!cleanCode) {
      throw new BadRequestError('Invite code is required', 'validation_error');
    }

    const invitesCol = getInvitesCollection();
    const invite = await invitesCol.findOne({ inviteCode: cleanCode });
    if (!invite) {
      throw new NotFoundError('Invite code not found', 'invite_not_found');
    }

    if (invite.inviterId === userId) {
      throw new BadRequestError('Cannot accept your own invite', 'cannot_accept_own_invite');
    }

    const now = new Date();
    if (
      invite.status === 'expired' ||
      (invite.status === 'pending' && invite.expiresAt && invite.expiresAt.getTime() < now.getTime())
    ) {
      await invitesCol.updateOne({ _id: invite._id }, { $set: { status: 'expired' } });
      throw new BadRequestError('Invite link has expired', 'invite_expired');
    }

    if (invite.status === 'accepted') {
      if (invite.acceptedByUserId === userId) {
        return;
      }
      throw new ConflictError('Invite code has already been used', 'invite_already_used');
    }

    await invitesCol.updateOne(
      { _id: invite._id },
      {
        $set: {
          status: 'accepted',
          acceptedByUserId: userId,
          acceptedAt: now,
        },
      }
    );

    await getReferralsCollection().updateOne(
      { inviteeId: userId },
      {
        $setOnInsert: {
          _id: new ObjectId(),
          inviterId: invite.inviterId,
          inviteeId: userId,
          inviteCode: cleanCode,
          acceptedAt: now,
        },
      },
      { upsert: true }
    );
  }
}

export const defaultContactsService = new ContactsService();
