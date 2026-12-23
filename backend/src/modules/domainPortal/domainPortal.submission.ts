import type { Request, RequestHandler, Response } from 'express';
import type { SeasonService } from '../seasons/season.service';
import { formatVietnamTimestampVi, normalizeAcademicYearCode } from '../seasons/seasonTimeline.helper';
import { ApiError } from '../../shared/errors/apiError';
import { withSchoolSupplementLock } from './domainPortal.schoolSupplementSync';
import { asyncHandler } from '../../shared/http/asyncHandler';

type Track = 'INDIVIDUAL' | 'COLLECTIVE' | 'WHITE_BIRD';
const pending = new Set<string>();

export function assertNoPortalSubmission(track: Track, id: string): void {
  if (pending.has(`${track}:${id}`)) {
    throw ApiError.conflict('Hồ sơ đang được ghi nhận. Vui lòng thử lại sau.', 'SUBMISSION_IN_PROGRESS');
  }
}

export async function withIndividualWrite<T>(id: string, action: () => Promise<T>): Promise<T> {
  assertNoPortalSubmission('INDIVIDUAL', id);
  const key = 'INDIVIDUAL:' + id;
  pending.add(key);
  try {
    return await withSchoolSupplementLock(id, action);
  } finally {
    pending.delete(key);
  }
}

export function portalSubmissionHandler(
  track: Track,
  handle: (req: Request, res: Response) => Promise<void>
): RequestHandler {
  return asyncHandler(async (req, res) => {
    const id = req.params.id;
    if (track === 'INDIVIDUAL') return withIndividualWrite(id, () => handle(req, res));
    assertNoPortalSubmission(track, id);
    const key = `${track}:${id}`;
    pending.add(key);
    try {
      await handle(req, res);
    } finally {
      pending.delete(key);
    }
  });
}

export function requirePortalApplicant(
  req: Request,
  role: 'STUDENT' | 'COLLECTIVE_PREPARER',
  email?: string,
  userId?: string
) {
  const actor = req.actor;
  if (!actor) throw ApiError.unauthorized();
  if (actor.activeRole !== role ||
      (email && actor.email.toLowerCase() !== email.toLowerCase() && actor.userId !== userId) ||
      (!email && userId && actor.userId !== userId)) {
    throw ApiError.forbidden('Bạn không có quyền nộp hồ sơ này.');
  }
  return actor;
}

export async function assertPortalSubmissionOpen(
  service: SeasonService,
  track: Track,
  seasonKey?: string
) {
  const active = await service.getActiveSeason();
  if (seasonKey && seasonKey !== active.id && normalizeAcademicYearCode(seasonKey) !== active.code) {
    throw ApiError.badRequest('Mùa xét của hồ sơ hiện không mở tiếp nhận.', 'SEASON_NOT_ACTIVE');
  }
  if (track === 'INDIVIDUAL') service.assertIndividualSubmissionOpen(active);
  if (track === 'COLLECTIVE') service.assertCollectiveSubmissionOpen(active);
  if (track === 'WHITE_BIRD') {
    const awardYear = active.code.split('-')[1];
    const scheduledDeadline = new Date(`${awardYear}-11-30T00:00:00+07:00`);
    const extensionEnd = service.getApplicantSubmissionExtensionEnd(active);
    // Only seasons with a joint extension share the extended collective intake date.
    const end = extensionEnd
      ? new Date(Math.max(scheduledDeadline.getTime() - 1, extensionEnd.getTime(), active.collectiveSubmissionEnd.getTime()))
      : new Date(scheduledDeadline.getTime() - 1);
    if (!Number.isFinite(end.getTime()) || Date.now() > end.getTime()) {
      throw ApiError.badRequest(
        extensionEnd
          ? `Đã hết hạn nộp hồ sơ Cánh chim trắng. Đợt gia hạn kết thúc lúc ${formatVietnamTimestampVi(end)}.`
          : `Đã hết hạn nộp hồ sơ Cánh chim trắng. Hồ sơ gửi trước ngày 30/11/${awardYear} (giờ Việt Nam).`,
        'WHITE_BIRD_SUBMISSION_WINDOW_CLOSED'
      );
    }
  }
  return active;
}

export function assertPortalSupplementOpen(deadline: unknown): void {
  if (!deadline) return;
  const value = String(deadline).trim().replace(
    /^(\d{1,2}:\d{2})\s*·\s*(\d{1,2}\/\d{1,2}\/\d{4})$/, '$2 $1'
  );
  const localDate = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s*·?\s*(\d{2}):(\d{2}))?$/.exec(value);
  const isoDateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
  const closesAt = localDate
    ? new Date(`${localDate[3]}-${localDate[2].padStart(2, '0')}-${localDate[1].padStart(2, '0')}T${localDate[4] || '23'}:${localDate[5] || '59'}:${localDate[4] ? '00' : '59.999'}+07:00`)
    : new Date(isoDateOnly ? `${value}T23:59:59.999+07:00` : value);
  if (!Number.isFinite(closesAt.getTime())) {
    throw ApiError.conflict('Không xác định được hạn bổ sung. Vui lòng liên hệ cán bộ xét duyệt.', 'SUPPLEMENT_DEADLINE_INVALID');
  }
  if (Date.now() > closesAt.getTime()) {
    throw ApiError.badRequest('Đã hết hạn gửi bổ sung theo yêu cầu của cán bộ.', 'SUPPLEMENT_WINDOW_CLOSED');
  }
}
