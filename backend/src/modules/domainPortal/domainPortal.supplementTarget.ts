import type { PrismaTransactionScope } from '@prisma/client';
import { ApiError } from '../../shared/errors/apiError';
import { assertPortalSupplementOpen } from './domainPortal.submission';

type Row = Record<string, any>;
const closed = () => ApiError.conflict(
  'Yêu cầu không còn mở hoặc đã thay đổi. Vui lòng tải lại hồ sơ trước khi gửi.',
  'SUPPLEMENT_NOT_OPEN'
);

export function deadlineFields(deadline?: Date | string | null) {
  if (!deadline) return { deadlineAt: null, deadline: '' };
  const date = new Date(deadline);
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Ho_Chi_Minh', dateStyle: 'short', timeStyle: 'short', hourCycle: 'h23',
  }).format(date);
  return { deadlineAt: date.toISOString(), deadline: parts.replace(', ', ' · ') };
}

const sameItem = (request: Row, source: Row) =>
  request.requirementId === source.criterionOrReqCode &&
  ((request.declarationId || '') === (source.targetDeclarationId || '') ||
    request.declarationId === String(source.targetDeclarationId || '').replace(/^.*?__/, ''));

export function matchesSchoolAlias(copy: Row, db: Row, maxDelayMs = 2000): boolean {
  return /^sup-req-\d{13}$/.test(copy.id) &&
    (!copy.originatingReviewStage || copy.originatingReviewStage === 'SCHOOL') &&
    db.stage === 'SCHOOL' && Boolean(db.criterionOrReqCode) && sameItem(copy, db) &&
    (copy.targetEvidenceLinkId || '') === (db.targetEvidenceLinkId || '') &&
    Boolean(copy.message) && copy.message === db.requestReason &&
    Math.abs(Number(copy.id.slice(8)) - new Date(db.requestedAt).getTime()) <= maxDelayMs;
}

// Older school clients issued a second ID at creation. Only pair unique matches both ways.
export function requestAliases(requests: Row[], sources: Row[]) {
  const pairs = new Map<string, string>();
  const copies = requests.filter(r => /^sup-req-\d{13}$/.test(r.id));
  for (const copy of copies) {
    const found = sources.filter(row => matchesSchoolAlias(copy, row));
    if (found.length === 1 && copies.filter(r => matchesSchoolAlias(r, found[0])).length === 1) {
      pairs.set(copy.id, found[0].id);
    }
  }
  return pairs;
}

export const isWaiting = (r: Row) => !r.resolutionStatus &&
  !['student_returned', 'resumed_review', 'closed'].includes(r.staffStatus) &&
  !['completed', 'cancelled', 'responded'].includes(r.status) &&
  (r.staffStatus === 'waiting_student' || r.status === 'active' || r.status === 'open');

export function selectSupplement(id: unknown, requests: Row[], sources: Row[], stage: string) {
  if (typeof id !== 'string' || !id) {
    throw ApiError.badRequest('Chọn đúng yêu cầu cần gửi bổ sung.', 'SUPPLEMENT_ID_REQUIRED');
  }
  const target = requests.find(r => r.id === id);
  if (!target || !isWaiting(target) || (target.originatingReviewStage && target.originatingReviewStage !== stage)) throw closed();
  const aliases = requestAliases(requests, sources);
  const canonical = aliases.get(id) || id;
  const db = sources.find(s => s.id === canonical);
  const ids = new Set([canonical]);
  for (const [alias, key] of aliases) if (key === canonical) ids.add(alias);
  if (requests.some(r => ids.has(r.id) && !isWaiting(r))) throw closed();
  if (db) {
    if (db.stage !== stage || db.status !== 'OPEN' || db.responses?.length || !sameItem(target, db)) throw closed();
    assertPortalSupplementOpen(db.deadlineAt);
  } else {
    if (sources.some(s => s.stage === stage && sameItem(target, s))) throw closed();
    assertPortalSupplementOpen(target.deadlineAt || target.deadline);
  }
  return { ids, dbId: db?.id as string | undefined, target: requests.find(r => r.id === canonical) || target };
}

export interface SupplementReturn {
  dbId: string;
  applicationId: string;
  stage: string;
  actorId: string;
  actorName: string;
  explanation: string;
  evidenceIds: string[];
}

export async function recordSupplement(tx: PrismaTransactionScope, info: SupplementReturn) {
  const where = {
    id: info.dbId, track: 'INDIVIDUAL', stage: info.stage, status: 'OPEN', responses: { none: {} },
    individualApplication: { OR: [{ id: info.applicationId }, { applicationCode: info.applicationId }] },
  };
  const row = await tx.supplementRequest.findFirst({ where, select: { individualApplicationId: true, deadlineAt: true } });
  if (!row) throw closed();
  assertPortalSupplementOpen(row.deadlineAt);
  const updated = await tx.supplementRequest.updateMany({
    where: { ...where, deadlineAt: row.deadlineAt }, data: { status: 'RESUBMITTED' },
  });
  if (updated.count !== 1) throw closed();
  await tx.supplementResponse.create({ data: {
    supplementRequestId: info.dbId, responderUserId: info.actorId, responderNameSnapshot: info.actorName,
    explanationNote: info.explanation || 'Sinh viên đã bổ sung minh chứng',
    attachedEvidenceIds: info.evidenceIds,
  } });
  const openSupplementCount = await tx.supplementRequest.count({
    where: { individualApplicationId: row.individualApplicationId, status: 'OPEN', stage: info.stage },
  });
  await tx.individualApplication.updateMany({
    where: { id: row.individualApplicationId }, data: { openSupplementCount },
  });
}
