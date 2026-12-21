import { ApiError } from '../../shared/errors/apiError';
import type { AuthenticatedActor } from '../authorization/authorization.types';
import type { ISchoolReviewRepository } from './schoolReview.repository';
import type { SchoolApplicationDetailDto, SupplementRequestDto } from './schoolReview.types';

type PortalRow = Record<string, any>;

const notFound = () => ApiError.notFound('yêu cầu bổ sung hồ sơ', 'SUPPLEMENT_NOT_FOUND');
const notOpen = () => ApiError.conflict('Yêu cầu không còn chờ sinh viên bổ sung. Vui lòng tải lại hồ sơ.', 'SUPPLEMENT_NOT_OPEN');
const ambiguous = () => ApiError.conflict('Các bản ghi yêu cầu chưa đồng nhất. Vui lòng đối chiếu trước khi thu hồi.', 'SUPPLEMENT_RECALL_AMBIGUOUS');

// The portal removes the application prefix when mapping declaration IDs for display.
function portalDeclaration(id?: string | null) {
  return id?.includes('__') ? id.slice(id.indexOf('__') + 2) : id ?? null;
}

function sameScope(a: PortalRow, b: PortalRow) {
  return a.criterionId === b.criterionId && a.requirementId === b.requirementId &&
    portalDeclaration(a.declarationId) === portalDeclaration(b.declarationId);
}

// An older UI wrote a second ID immediately after a successful server request.
// Require a unique match in both directions. Never infer a recall from a declaration alone.
function recallTargets(detail: SchoolApplicationDetailDto, id: string, student: PortalRow[], staff: PortalRow[]) {
  const rows = [...student, ...staff];
  const school = detail.supplementRequests.filter(r => r.stage === 'SCHOOL' && r.track === 'INDIVIDUAL' &&
    (r.individualApplicationId === detail.id || r.individualApplicationId === detail.applicationCode));
  const canonical = school.find(r => r.id === id);
  const target = rows.find(r => r.id === id);
  if (!canonical && !target) throw notFound();

  const isPair = (copy: PortalRow, request: SupplementRequestDto) =>
    /^sup-req-\d{13}$/.test(copy.id) && copy.requirementId === request.criterionOrReqCode &&
    (copy.declarationId ?? null) === (request.targetDeclarationId ?? null) &&
    copy.message === request.requestReason &&
    Math.abs(Number(copy.id.slice(8)) - request.requestedAt.getTime()) <= 2000;
  const pairs = target && !canonical ? school.filter(r => isPair(target, r)) : [];
  if (pairs.length > 1) throw ambiguous();
  const request = canonical ?? pairs[0];
  const aliases = new Set(request ? rows.filter(r => isPair(r, request)).map(r => r.id) : []);
  if (aliases.size > 1 || (aliases.size && !target)) throw ambiguous();
  if (request && rows.some(r =>
    r.id.startsWith('sup-req-') && !aliases.has(r.id) && r.staffStatus === 'waiting_student' &&
    r.message === request.requestReason && r.requirementId === request.criterionOrReqCode &&
    portalDeclaration(r.declarationId) === portalDeclaration(request.targetDeclarationId)
  )) throw ambiguous();
  const ids = new Set([id, ...aliases]);
  if (request) ids.add(request.id);

  for (const key of ids) {
    const copies = rows.filter(r => r.id === key);
    const requiredBoth = key !== request?.id || ids.size > 1;
    if (requiredBoth && (!student.some(r => r.id === key) || !staff.some(r => r.id === key))) throw ambiguous();
    if (copies.some(r =>
      (r.originatingReviewStage && r.originatingReviewStage !== 'SCHOOL') ||
      (r.requestingReviewUnitId && r.requestingReviewUnitId !== detail.schoolReviewUnitId)
    )) throw notFound();
    if (target && copies.some(r => !sameScope(r, target) || r.message !== target.message)) throw ambiguous();
    if (aliases.has(key) && copies.some(r => school.filter(s => isPair(r, s)).length !== 1)) throw ambiguous();
    if (copies.some(r => r.resolutionStatus !== 'CANCELLED' && (
      r.resolutionStatus || r.respondedAt || r.studentRespondedAt || r.studentReturnedAt || r.responses?.length ||
      r.staffStatus !== 'waiting_student' || !['active', 'open'].includes(r.status)
    ))) throw notOpen();
  }
  if (request && (request.responses?.length || !['OPEN', 'CANCELLED'].includes(request.status))) throw notOpen();
  if (!request && school.some(r => r.status === 'OPEN' && r.criterionOrReqCode === target?.requirementId &&
    portalDeclaration(r.targetDeclarationId) === portalDeclaration(target?.declarationId))) throw ambiguous();
  return { ids, request, target };
}

function updateStaffRecord(staff: PortalRow, student: PortalRow | undefined, requests: PortalRow[], target: PortalRow,
  pending: PortalRow[], actor: AuthenticatedActor, resolvedAt: string, declarationId?: string | null) {
  const ws = staff.workspaceState;
  const waiting = pending.find(r => r.staffStatus === 'waiting_student');
  const returned = pending.find(r => r.staffStatus === 'student_returned');
  const nextStatus = waiting ? 'supplement_requested' : returned ? 'supplement_returned' : 'under_review';
  const nextReview = (status: string) =>
    ['supplement_requested', 'supplement_returned', 'school_supplement'].includes(status) ? nextStatus : status;
  const originalKey = declarationId ? 'decl:' + declarationId : undefined;
  const key = originalKey && ws.scopeRecords?.[originalKey] ? originalKey :
    target.declarationId ? 'decl:' + target.declarationId : 'req:' + target.requirementId;
  const scope = ws.scopeRecords?.[key];
  const reset = scope?.status === 'needs_supplement' && !pending.some(r => sameScope(r, target));
  const historyId = 'hist-recall-' + target.id;
  const history = ws.historyEvents || [];
  const criterionId = target.criterionId;
  const conclusion = ws.criterionConclusions?.[criterionId];
  const criteriaReview = staff.criteriaReview?.map((item: PortalRow) => {
    if (item.criterionId !== criterionId || !['needs_supplement', 'supplement_requested'].includes(item.status)) return item;
    const other = pending.filter(r => r.criterionId === criterionId);
    if (other.some(r => r.staffStatus === 'waiting_student')) return item;
    if (other.length) return { ...item, status: 'supplement_returned', noteSummary: other[0].studentExplanation };
    const reviewed = Boolean(conclusion || ws.criterionCompletedMap?.[criterionId]);
    return {
      ...item,
      status: conclusion?.conclusion === 'fail' ? 'needs_discussion' : reviewed ? 'reviewed' : 'not_reviewed',
      noteSummary: conclusion?.reason,
    };
  });
  return {
    ...staff,
    ...(student && { studentApplication: student }),
    workspaceState: {
      ...ws,
      supplementRequests: requests,
      ...(reset && { scopeRecords: { ...ws.scopeRecords, [key]: { ...scope, status: 'not_reviewed' } } }),
      historyEvents: history.some((event: PortalRow) => event.id === historyId) ? history : [{
        id: historyId, timestamp: new Date(resolvedAt).toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' }),
        actorName: actor.fullName, actorRoleLabel: 'Cán bộ sơ tuyển', tone: 'neutral',
        description: 'Đã thu hồi yêu cầu bổ sung cho ' + (target.declarationTitle || target.requirementTitle || target.requirementId) + '.',
      }, ...history],
    },
    criteriaReview,
    workflowStatus: nextReview(staff.workflowStatus),
    schoolPreliminaryStatus: nextReview(staff.schoolPreliminaryStatus),
    supplementSummary: {
      ...staff.supplementSummary,
      activeStatus: (waiting || returned)?.staffStatus ?? null,
      latestRequest: waiting || returned,
      requestCount: requests.length,
    },
  };
}

export async function recallSchoolSupplement(repo: ISchoolReviewRepository, actor: AuthenticatedActor,
  detail: SchoolApplicationDetailDto, id: string, note?: string) {
  const { portalState, savePortalStateToDisk } = await import('../domainPortal/domainPortal.state');
  const key = portalState.studentApplications[detail.applicationCode] ? detail.applicationCode : detail.id;
  const findStaff = () => portalState.individualStaffRecords.findIndex(r =>
    r.applicationId === detail.applicationCode || r.applicationId === detail.id);
  const student = portalState.studentApplications[key];
  const staff = portalState.individualStaffRecords[findStaff()];
  if (detail.currentReviewStage !== 'SCHOOL_PRELIMINARY' || detail.schoolForwardedAt ||
      (staff && (staff.currentReviewStage !== 'SCHOOL' || staff.schoolReviewSummary?.isForwardedToCity ||
        (staff.workspaceState?.reviewStage && staff.workspaceState.reviewStage !== 'SCHOOL') ||
        (staff.schoolReviewUnitId && staff.schoolReviewUnitId !== detail.schoolReviewUnitId))) ||
      (student?.reviewStage && student.reviewStage !== 'SCHOOL')) throw notFound();

  const { ids, request, target } = recallTargets(detail, id,
    student?.supplementRequests ?? [], staff?.workspaceState?.supplementRequests ?? []);
  if (request?.id !== id && await repo.getSupplementRequestById(id)) throw notFound();
  const result = { id, individualApplicationId: detail.id, stage: 'SCHOOL' as const, status: 'CANCELLED' as const,
    cancelledIds: [...ids] };
  const alreadyCancelled = request ? request.status === 'CANCELLED' : target?.resolutionStatus === 'CANCELLED';
  if (alreadyCancelled && [...(student?.supplementRequests ?? []), ...(staff?.workspaceState?.supplementRequests ?? [])]
    .every(r => !ids.has(r.id) || r.resolutionStatus === 'CANCELLED')) return result;
  const resolved = request?.status === 'OPEN'
    ? await repo.resolveSupplementRequest(request.id, 'CANCELLED', actor.userId, note) : request;
  if (resolved && resolved.status !== 'CANCELLED') throw notOpen();

  if (target) {
    // Re-read after the SQL transaction to retain the latest student draft, evidence and sibling requests.
    const currentStudent = portalState.studentApplications[key];
    const index = findStaff();
    const currentStaff = portalState.individualStaffRecords[index];
    const resolvedAt = resolved?.resolvedAt?.toISOString() || target.resolvedAt || new Date().toISOString();
    const close = (r: PortalRow) => ids.has(r.id) && r.resolutionStatus !== 'CANCELLED' ? {
      ...r, status: 'completed', staffStatus: 'closed', resolutionStatus: 'CANCELLED',
      resolvedAt, resolvedByUserId: resolved?.resolvedByUserId ?? actor.userId, resolutionNote: note,
    } : r;
    const studentRequests = (currentStudent?.supplementRequests ?? []).map(close);
    const staffRequests = (currentStaff?.workspaceState?.supplementRequests ?? []).map(close);
    const pending = [...staffRequests, ...studentRequests].filter(r => r.originatingReviewStage !== 'CITY' &&
      (r.staffStatus === 'waiting_student' || r.staffStatus === 'student_returned'));
    const waiting = pending.some(r => r.staffStatus === 'waiting_student');
    if (currentStudent) {
      const recommendation = [currentStaff?.schoolPreliminaryStatus, currentStudent.schoolPreliminaryStatus]
        .find(status => ['recommended_forwarding', 'not_recommended', 'preliminary_completed'].includes(status));
      portalState.studentApplications[key] = {
        ...currentStudent,
        supplementRequests: studentRequests,
        status: waiting ? 'supplement_required' : pending.length ? 'supplement_sent' : 'under_review',
        schoolPreliminaryStatus: recommendation ?? (waiting ? 'SCHOOL_SUPPLEMENT_REQUESTED' :
          pending.length ? 'SCHOOL_SUPPLEMENT_RESUBMITTED' : 'under_review'),
      };
    }
    if (currentStaff?.workspaceState) {
      portalState.individualStaffRecords[index] = updateStaffRecord(currentStaff, portalState.studentApplications[key],
        staffRequests, target, pending, actor, resolvedAt, request?.targetDeclarationId);
    }
    savePortalStateToDisk();
  }

  if (!alreadyCancelled) {
    await repo.recordAuditEvent({
      actorUserId: actor.userId, applicationId: detail.id, seasonId: detail.seasonId,
      institutionId: detail.institutionId, schoolReviewUnitId: detail.schoolReviewUnitId,
      action: 'CANCEL_SCHOOL_SUPPLEMENT', metadata: { supplementId: id, cancelledIds: [...ids], note },
    });
  }
  return result;
}
