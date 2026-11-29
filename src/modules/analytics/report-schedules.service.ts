import { ObjectId, type Db } from 'mongodb';
import {
  getDb,
  getReportSchedulesCollection,
  type ReportScheduleDayOfWeek,
  type ReportScheduleDocument,
} from '../../db/mongo.js';
import { BadRequestError, ForbiddenError, NotFoundError } from '../../utils/errors.js';
import { defaultAnalyticsService } from './analytics.service.js';

export const MAX_ACTIVE_REPORT_SCHEDULES = 3;

export interface CreateReportScheduleInput {
  scheduleType: 'weekly' | 'monthly';
  dayOfWeek?: ReportScheduleDayOfWeek;
  dayOfMonth?: number;
  timeOfDay: string;
  timezone: string;
  email: string;
  active?: boolean;
}

export interface UpdateReportScheduleInput {
  scheduleType?: 'weekly' | 'monthly';
  dayOfWeek?: ReportScheduleDayOfWeek;
  dayOfMonth?: number;
  timeOfDay?: string;
  timezone?: string;
  email?: string;
  active?: boolean;
}

export function serializeReportSchedule(doc: ReportScheduleDocument) {
  return {
    id: doc._id.toString(),
    userId: doc.userId,
    scheduleType: doc.scheduleType,
    dayOfWeek: doc.dayOfWeek ?? null,
    dayOfMonth: doc.dayOfMonth ?? null,
    timeOfDay: doc.timeOfDay,
    timezone: doc.timezone,
    email: doc.email,
    active: Boolean(doc.active),
    lastSentAt: doc.lastSentAt ? doc.lastSentAt.toISOString() : null,
    lastReportSummary: doc.lastReportSummary ?? null,
    createdAt: doc.createdAt instanceof Date ? doc.createdAt.toISOString() : String(doc.createdAt),
    updatedAt: doc.updatedAt instanceof Date ? doc.updatedAt.toISOString() : String(doc.updatedAt),
  };
}

/**
 * Manages user-configured weekly/monthly analytics report email schedules.
 */
export class ReportSchedulesService {
  private customDb?: Db;

  constructor(customDb?: Db) {
    this.customDb = customDb;
  }

  private db(): Db {
    return this.customDb ?? getDb();
  }

  private parseId(id: string): ObjectId {
    if (!ObjectId.isValid(id) || String(new ObjectId(id)) !== id) {
      throw new NotFoundError('Report schedule not found', 'schedule_not_found');
    }
    return new ObjectId(id);
  }

  async listSchedules(userId: string) {
    const docs = await getReportSchedulesCollection(this.db())
      .find({ userId })
      .sort({ createdAt: -1 })
      .toArray();
    return { schedules: docs.map(serializeReportSchedule) };
  }

  async createSchedule(userId: string, input: CreateReportScheduleInput) {
    const col = getReportSchedulesCollection(this.db());
    const activeCount = await col.countDocuments({ userId, active: true });
    if (input.active !== false && activeCount >= MAX_ACTIVE_REPORT_SCHEDULES) {
      throw new BadRequestError(
        `Maximum of ${MAX_ACTIVE_REPORT_SCHEDULES} active report schedules allowed per user`,
        'max_schedules_reached'
      );
    }

    const now = new Date();
    const doc: ReportScheduleDocument = {
      userId,
      scheduleType: input.scheduleType,
      ...(input.scheduleType === 'weekly' && input.dayOfWeek ? { dayOfWeek: input.dayOfWeek } : {}),
      ...(input.scheduleType === 'monthly' && input.dayOfMonth ? { dayOfMonth: input.dayOfMonth } : {}),
      timeOfDay: input.timeOfDay,
      timezone: input.timezone,
      email: input.email,
      active: input.active !== false,
      lastSentAt: null,
      lastReportSummary: null,
      createdAt: now,
      updatedAt: now,
    };

    const res = await col.insertOne(doc);
    doc._id = res.insertedId;
    return { schedule: serializeReportSchedule(doc) };
  }

  async updateSchedule(userId: string, scheduleId: string, input: UpdateReportScheduleInput) {
    const oid = this.parseId(scheduleId);
    const col = getReportSchedulesCollection(this.db());
    const existing = await col.findOne({ _id: oid });
    if (!existing) {
      throw new NotFoundError('Report schedule not found', 'schedule_not_found');
    }
    if (existing.userId !== userId) {
      throw new ForbiddenError('Cannot modify another user report schedule', 'forbidden');
    }

    const nextActive = input.active !== undefined ? input.active : existing.active;
    if (!existing.active && nextActive) {
      const activeCount = await col.countDocuments({ userId, active: true, _id: { $ne: oid } });
      if (activeCount >= MAX_ACTIVE_REPORT_SCHEDULES) {
        throw new BadRequestError(
          `Maximum of ${MAX_ACTIVE_REPORT_SCHEDULES} active report schedules allowed per user`,
          'max_schedules_reached'
        );
      }
    }

    const nextType = input.scheduleType ?? existing.scheduleType;
    const nextDayOfWeek =
      nextType === 'weekly' ? (input.dayOfWeek ?? existing.dayOfWeek ?? 'mon') : undefined;
    const nextDayOfMonth =
      nextType === 'monthly' ? (input.dayOfMonth ?? existing.dayOfMonth ?? 1) : undefined;

    const $set: Partial<ReportScheduleDocument> = {
      scheduleType: nextType,
      timeOfDay: input.timeOfDay ?? existing.timeOfDay,
      timezone: input.timezone ?? existing.timezone,
      email: input.email ?? existing.email,
      active: nextActive,
      updatedAt: new Date(),
    };
    const $unset: Record<string, ''> = {};
    if (nextType === 'weekly') {
      $set.dayOfWeek = nextDayOfWeek;
      $unset.dayOfMonth = '';
    } else {
      $set.dayOfMonth = nextDayOfMonth;
      $unset.dayOfWeek = '';
    }

    const updated = await col.findOneAndUpdate(
      { _id: oid, userId },
      Object.keys($unset).length > 0 ? { $set, $unset } : { $set },
      { returnDocument: 'after' }
    );
    if (!updated) {
      throw new NotFoundError('Report schedule not found', 'schedule_not_found');
    }
    return { schedule: serializeReportSchedule(updated) };
  }

  async deleteSchedule(userId: string, scheduleId: string) {
    const oid = this.parseId(scheduleId);
    const col = getReportSchedulesCollection(this.db());
    const existing = await col.findOne({ _id: oid });
    if (existing && existing.userId !== userId) {
      throw new ForbiddenError('Cannot delete another user report schedule', 'forbidden');
    }
    await col.deleteOne({ _id: oid, userId });
    return { deleted: true };
  }

  async previewSchedulePdf(userId: string, scheduleId: string): Promise<{ pdfBuffer: Buffer; filename: string }> {
    const oid = this.parseId(scheduleId);
    const existing = await getReportSchedulesCollection(this.db()).findOne({ _id: oid });
    if (!existing) {
      throw new NotFoundError('Report schedule not found', 'schedule_not_found');
    }
    if (existing.userId !== userId) {
      throw new ForbiddenError('Cannot preview another user report schedule', 'forbidden');
    }
    const period = existing.scheduleType === 'monthly' ? '30d' : '7d';
    return defaultAnalyticsService.exportCreatorPdf(userId, { period });
  }
}

export const defaultReportSchedulesService = new ReportSchedulesService();
