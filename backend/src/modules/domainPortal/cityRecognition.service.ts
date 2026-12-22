import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { PrismaTransactionScope } from '@prisma/client';
import type {
  RecognitionCandidate, RecognitionPreview, RecognitionResult, RecognitionRow,
} from '../../../../packages/contracts/src/cityRecognition';
import { dbManager } from '../../shared/database/prismaClient';
import { logger } from '../../shared/logging/logger';
import { normalizeAcademicYearCode } from '../seasons/seasonTimeline.helper';
import { portalState, appendPortalAuditLog, createDefaultCriteriaReviewList, isLegacyMockOrTestAppId, isNonUdnInstitutionRecord } from './domainPortal.state';
import { isDraftStudentAppStatus } from './domainPortal.individual.sync';
import { withIndividualWrite } from './domainPortal.submission';
import { ensurePortalStateHydratedFromNeonDb, isNeonDbSyncEnabled, serializePortalWrite, writePersistentRecord, cacheCommittedReview } from './domainPortal.dbSync';
import { matchCityRows, schoolCode } from './cityRecognition.match';
import { applyCityOutcome, inspectCityOutcome, cityReviewFingerprint, captureCityReview, restoreCityReview } from './cityRecognition.outcome';
import {
  type CityContext, type Officer, type Consent,
  readCityContext, recordGrades, revertGrades, previousRelational, saveConsent,
} from './cityRecognition.repository';

type RecordRow = (typeof portalState.individualStaffRecords)[number];
type Action = 'confirm' | 'undo' | 'cancel' | 'automatic';
const previewKey = randomBytes(32);

function submittedIdentity(record: RecordRow, student: RecordRow, ctx: CityContext) {
  const id = record.applicationId;
  const row = ctx.rows.get(id);
  const unit = record.schoolReviewUnitId;
  if (!student || student.applicationId !== id || !unit || isLegacyMockOrTestAppId(id) ||
    isNonUdnInstitutionRecord(record) || isNonUdnInstitutionRecord(student) ||
    (student.schoolReviewUnitId && student.schoolReviewUnitId !== unit) ||
    isDraftStudentAppStatus(student.status, student.schoolPreliminaryStatus) ||
    !(student.submissionRecordedAt || student.submittedAt || row?.submittedToSchoolAt || ctx.forwarded(id, unit)) ||
    (row && (row.seasonId !== ctx.season.id || row.schoolReviewUnitId !== unit))) return;
  const year = student.seasonId || student.season || record.schoolYear || row?.seasonId;
  if (year !== ctx.season.id && normalizeAcademicYearCode(year) !== ctx.season.code) return;
  const profile = student.applicantProfileSnapshot;
  const fields: RecognitionRow = {
    studentCode: String(student.student?.studentId || student.student?.studentCode || '').trim(),
    fullName: String(student.student?.fullName || profile?.fullName || '').trim(),
    className: String(profile?.className || student.student?.class || '').trim(),
    school: String(student.student?.university || '').trim(),
  };
  // Only use school and class from the submission, never values inferred for display.
  const actualUnit = schoolCode(fields.school);
  const schoolConflict = (actualUnit && unit.startsWith('unit-') && unit !== 'unit-' + actualUnit) ||
    (profile?.institutionName && schoolCode(profile.institutionName) !== actualUnit);
  const classConflict = student.student?.class && fields.className !== student.student.class.trim();
  const identity = createHash('sha256').update(JSON.stringify([ctx.season.id, id, unit,
    student.applicantUserId, student.student?.email, classConflict, Boolean(schoolConflict), fields])).digest('hex');
  return { fields: { ...fields, school: schoolConflict ? '' : fields.school,
    className: classConflict ? '' : fields.className }, identity };
}

function candidate(record: RecordRow, ctx: CityContext, actorId: string) {
  const applicationId = record.applicationId;
  const stored = portalState.studentApplications[applicationId];
  const match = submittedIdentity(record, stored, ctx);
  if (!match) return;
  const row = ctx.rows.get(applicationId);
  const consent = ctx.consents.get(applicationId);
  const unit = record.schoolReviewUnitId;
  const batch = ctx.forwarded(applicationId, unit);
  const pending = Boolean(consent && !consent.previous);
  const copies: RecordRow[] = stored.supplementRequests || [];
  const dbRequests = (row?.supplementRequests || []).map(r => ({
    id: r.id, originatingReviewStage: 'CITY', message: r.requestReason, responses: r.responses,
    status: r.status === 'OPEN' ? 'active' : 'responded',
    staffStatus: r.status === 'OPEN' ? 'waiting_student' : 'student_returned',
  }));
  const merged = copies.map(copy => {
    const db = dbRequests.find(r => r.id === copy.id);
    if (!db || copy.originatingReviewStage === 'SCHOOL') return copy;
    const replies: RecordRow[] = copy.responses || [];
    const returned = db.staffStatus === 'student_returned' || copy.staffStatus === 'student_returned';
    return {
      ...copy, ...db, status: returned ? 'responded' : 'active',
      staffStatus: returned ? 'student_returned' : 'waiting_student', resolutionStatus: undefined,
      responses: [...replies.filter(r => !db.responses.some(reply => reply.id === r.id)), ...db.responses],
    };
  });
  const missing = dbRequests.filter(r => !copies.some(c => c.id === r.id));
  const student = dbRequests.length ? { ...stored, supplementRequests: [...merged, ...missing] } : stored;
  const inspection = inspectCityOutcome(record, student);
  const requests = inspection.requests;
  const reasons = [...inspection.reasons];
  let state: RecognitionCandidate['state'] = inspection.state;
  const fingerprint = cityReviewFingerprint(record, student);
  if (row && (row.finalResult || row.committeeDecisions.length || ['PUBLISHED', 'FINALIZED_RECOGNIZED',
    'FINALIZED_NOT_RECOGNIZED'].includes(row.cityWorkflowStatus))) {
    state = 'protected';
    reasons.push('Hồ sơ đã có quyết định riêng của Hội đồng.');
  } else if (!batch && state !== 'protected' && state !== 'already') {
    state = ctx.sent.has(unit) ? 'excluded' : 'waiting';
    reasons.push(state === 'excluded' ? 'Trường đã chuyển nhưng chưa xác minh được hồ sơ trong lô.' : 'Chờ trường chuyển chính thức.');
  } else if (state === 'ready' || state === 'conflict') {
    if (row?.cityJudgments.some(g => g.judgmentStatus === 'UNSUITABLE') || row?.cityOfficerOverallStatus === 'UNSUITABLE') {
      reasons.push('Đã có đánh giá Không đạt cấp ĐHĐN.');
    }
    if (requests.length && !inspection.requests.length) reasons.push('Có yêu cầu bổ sung chưa hoàn tất.');
    if (reasons.length) state = 'conflict';
  }
  if (dbRequests.some(r => copies.some(c => c.id === r.id && c.originatingReviewStage === 'SCHOOL'))) {
    state = 'protected';
    reasons.push('Cần kiểm tra lại cấp gửi yêu cầu bổ sung.');
  }
  if (consent && consent.identity !== match.identity) {
    state = 'protected';
    reasons.push('Thông tin sinh viên đã thay đổi. Cần kiểm tra và đối chiếu lại.');
  }
  const canUndo = state === 'already' && !!batch && consent?.actor.id === actorId &&
    consent?.previous?.fingerprint === fingerprint && !requests.length;
  const signature = createHmac('sha256', previewKey).update(JSON.stringify([
    actorId, match.identity, state, fingerprint, consent?.confirmedAt, batch?.batchId, row, requests,
  ])).digest('base64url');
  const view: RecognitionCandidate = {
    applicationId, ...match.fields, token: applicationId + '.' + signature,
    state, pending, canUndo, canCancel: pending && consent?.actor.id === actorId, reasons, requests,
  };
  return { view, identity: match.identity, record, student, row, consent, batch };
}

export async function cityPreview(actorId: string, rows?: RecognitionRow[]): Promise<RecognitionPreview> {
  const db = await dbManager.getClient();
  const ctx = await readCityContext(db);
  const candidates = portalState.individualStaffRecords.flatMap(record => {
    if (!rows && !ctx.consents.has(record.applicationId)) return [];
    const view = candidate(record, ctx, actorId)?.view;
    return view && (rows || view.pending || view.canUndo) ? [view] : [];
  });
  return { season: ctx.season.code, candidates, matches: rows ? matchCityRows(rows, candidates) : [] };
}

type Candidate = NonNullable<ReturnType<typeof candidate>>;
type Mutation = { status: RecognitionResult['status']; message: string; next?: { record: RecordRow; student: RecordRow } };

async function changeDecision(
  tx: PrismaTransactionScope, item: Candidate, seasonId: string, actor: Officer, action: Action, conflict: boolean,
): Promise<Mutation | undefined> {
  const { view, identity, record, student, row, consent } = item;
  const id = view.applicationId;
  const now = new Date();
  const decision: Consent = { applicationId: id, identity, seasonId, actor, confirmedAt: now.toISOString() };
  if (action === 'cancel') {
    if (!view.pending || consent?.actor.id !== actor.id) return;
    await saveConsent(tx, seasonId, id);
    return { status: 'cancelled', message: 'Đã hủy chờ.' };
  }
  if (action === 'undo') {
    if (!view.canUndo || !consent?.previous || Boolean(row) !== Boolean(consent.previous.relational)) return;
    const next = restoreCityReview(record, student, consent.previous.review, now);
    if (row) await revertGrades(tx, row, consent);
    await saveConsent(tx, seasonId, id);
    return { status: 'undone', message: 'Đã hoàn tác và khôi phục trạng thái trước khi xác nhận.', next };
  }
  if (action === 'automatic' && (!view.pending || consent?.actor.id !== actor.id)) return;
  if (view.state === 'waiting' && !view.pending && !conflict) {
    await saveConsent(tx, seasonId, id, decision);
    return { status: 'waiting', message: 'Đã lưu chờ trường chuyển chính thức.' };
  }
  if (view.state !== (conflict ? 'conflict' : 'ready')) return;
  if (!item.batch) return;
  const transferred = record.currentReviewStage === 'SCHOOL';
  const forwarded = transferred ? {
    ...record, schoolPreliminaryStatus: 'forwarded_to_city', schoolRecommendation: 'recommended',
    schoolReviewSummary: { ...record.schoolReviewSummary, isForwardedToCity: true,
      forwardedAt: item.batch.submittedAt.toISOString(), recommendation: 'recommended' },
  } : record;
  const applicant = transferred ? { ...student, reviewStage: 'CITY',
    schoolPreliminaryStatus: 'forwarded_to_city', schoolRecommendation: 'recommended' } : student;
  const next = applyCityOutcome(forwarded, applicant, actor, now, conflict);
  // If the school snapshot lagged behind the official batch, undo must still land in the city inbox.
  const prior = transferred ? {
    ...forwarded, currentReviewStage: 'CITY', workflowStatus: 'unassigned',
    criteriaReview: createDefaultCriteriaReviewList(), reviewedCriteriaCount: 0,
    workspaceState: { reviewStage: 'CITY', workflowStatus: 'unassigned', isReviewCompleted: false,
      hasStartedReview: false, supplementRequests: record.workspaceState?.supplementRequests },
  } : record;
  if (row) await recordGrades(tx, row, actor, now);
  await saveConsent(tx, seasonId, id, {
    ...decision, previous: {
      review: captureCityReview(prior, applicant), relational: row && previousRelational(row),
      fingerprint: cityReviewFingerprint(next.record, next.student),
    },
  });
  return { status: 'recognized', message: 'Đã xác nhận Đạt 5/5, chờ Hội đồng công bố.', next };
}

async function commitOne(actor: Officer, token: string, action: Action, conflict: boolean, reason?: string): Promise<RecognitionResult> {
  const id = token.slice(0, token.lastIndexOf('.'));
  const skipped: RecognitionResult = { applicationId: id, status: 'skipped', message: 'Dữ liệu đã thay đổi hoặc chưa đủ điều kiện. Vui lòng đối chiếu lại.' };
  if (!id || !portalState.studentApplications[id]) return skipped;
  try {
    return await withIndividualWrite(id, () => serializePortalWrite(async () => {
      const db = await dbManager.getClient();
      const result = await db.$transaction(async tx => {
        const ctx = await readCityContext(tx, id);
        const record = portalState.individualStaffRecords.find(r => r.applicationId === id);
        const item = record && candidate(record, ctx, actor.id);
        if (!item || item.view.token !== token) return;
        const saved = await changeDecision(tx, item, ctx.season.id, actor, action, conflict);
        if (!saved) return;
        if (saved.next) {
          await writePersistentRecord(tx, 'staff_record', id, JSON.stringify(saved.next.record));
          await writePersistentRecord(tx, 'student_application', id, JSON.stringify(saved.next.student));
        }
        const actionCode = 'CITY_RECOGNITION_' + saved.status.toUpperCase();
        await tx.auditLogEvent.create({ data: {
          requestId: randomUUID(), actorUserId: actor.id, actorRole: 'CITY_OFFICER',
          track: 'INDIVIDUAL', applicationId: id, entityType: 'IndividualApplication', entityId: id, actionCode,
          metadata: { seasonId: ctx.season.id, automatic: action === 'automatic', conflict, reason: reason || null },
        } });
        return { ...saved, actionCode };
      }, { isolationLevel: 'Serializable', timeout: 10000 });
      if (!result) return skipped;
      if (result.next) {
        const next = result.next;
        portalState.individualStaffRecords = portalState.individualStaffRecords.map(r => r.applicationId === id ? next.record : r);
        cacheCommittedReview(id, next.record, next.student);
        portalState.studentApplications[id] = next.student;
      }
      appendPortalAuditLog({ track: 'INDIVIDUAL', applicationId: id, actorRole: 'CITY_OFFICER',
        actorId: actor.id, actorName: actor.name, action: result.actionCode, details: [result.message, reason].filter(Boolean).join(' ') });
      return { applicationId: id, status: result.status, message: result.message };
    }));
  } catch (error) {
    logger.warn('City recognition transaction failed', { error: error instanceof Error ? error.name : 'Unknown' });
    return { applicationId: id, status: 'error', message: 'Chưa lưu được. Vui lòng tải lại và kiểm tra hồ sơ.' };
  }
}

export async function decideCityRecognitions(actor: Officer, tokens: string[], action: Action, conflict = false, reason?: string) {
  const results: RecognitionResult[] = [];
  for (const token of tokens) results.push(await commitOne(actor, token, action, conflict, reason));
  return results;
}

export async function processPendingCityRecognitions() {
  const db = await dbManager.getClient();
  const ctx = await readCityContext(db);
  let failures = false;
  for (const consent of ctx.consents.values()) {
    if (consent.previous) continue;
    const record = portalState.individualStaffRecords.find(r => r.applicationId === consent.applicationId);
    const view = record && candidate(record, ctx, consent.actor.id)?.view;
    if (view?.state === 'ready') {
      const saved = await commitOne(consent.actor, view.token, 'automatic', false);
      if (saved.status !== 'recognized') failures = true;
    }
  }
  return !failures;
}

export async function resumeCityRecognitions(retries = 2) {
  if (!isNeonDbSyncEnabled()) return;
  try {
    if (await ensurePortalStateHydratedFromNeonDb() && await processPendingCityRecognitions()) return;
  } catch {
    logger.warn('Could not resume pending city recognitions. School forwarding is unaffected.');
  }
  if (retries) setTimeout(() => void resumeCityRecognitions(retries - 1), 30000).unref();
}
