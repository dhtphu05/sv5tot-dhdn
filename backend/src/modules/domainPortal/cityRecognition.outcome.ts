import { createHash } from 'node:crypto';
import { collectCriterionDeclarations } from './domainPortal.individual.sync';
import { submittedApplication } from './domainPortal.schoolSupplementSync';
import { createDefaultCriteriaReviewList } from './domainPortal.state';
import { isWaiting } from './domainPortal.supplementTarget';

// Persisted portal snapshots include both the older workspace format and current review records.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;
type Officer = { id: string; name: string };
const role = 'Cán bộ xét duyệt cấp Đại học Đà Nẵng';
const rows = (value: unknown): Row[] => Array.isArray(value) ? value : [];
const schoolWorkspace = (record: Row) =>
  (record.workspaceState?.reviewStage ?? record.currentReviewStage) === 'SCHOOL';
const open = (r: Row) => !r.resolutionStatus && !['closed', 'resumed_review'].includes(r.staffStatus) &&
  (isWaiting(r) || r.staffStatus === 'student_returned' || r.status === 'responded');

function cityRequests(record: Row, student: Row) {
  const summary = record.supplementSummary;
  const copies = [
    ...rows(record.workspaceState?.supplementRequests),
    ...rows(student.supplementRequests),
    ...(summary?.activeStatus && summary.latestRequest ? [summary.latestRequest] : []),
  ];
  // Older copies may omit the originating stage. A forwarded workspace can still
  // contain school requests. Never attribute a request solely by workspace stage.
  const groups = new Map<string, Row[]>();
  for (const row of copies) {
    if (row.id) groups.set(row.id, [...(groups.get(row.id) || []), row]);
  }
  let unknownStage = copies.some(r => !r.id && open(r));
  const requests = [...groups].flatMap(([id, group]) => {
    const current = group.filter(open);
    if (!current.length) return [];
    const school = group.some(r => r.originatingReviewStage === 'SCHOOL' ||
      ['SCHOOL_OFFICER', 'Cán bộ xét sơ tuyển'].includes(r.requestedByRole));
    const city = group.some(r => r.originatingReviewStage === 'CITY' ||
      ['CITY_OFFICER', 'CITY_MANAGER', 'Cán bộ xét duyệt', role].includes(r.requestedByRole));
    if (city === school) unknownStage = true;
    if (!city || school) return [];
    const replies = group.flatMap(r => rows(r.responses))
      .sort((a, b) => Date.parse(b.respondedAt) - Date.parse(a.respondedAt));
    const response = current.find(r => r.staffStatus === 'student_returned' || r.status === 'responded');
    return [{
      id, message: String(response?.message || current[0].message || ''),
      returned: Boolean(response || replies.length),
      latestResponse: String(replies[0]?.explanationNote ?? response?.studentExplanation ?? ''),
    }];
  });
  return { requests, unknownStage };
}

function failedCriteria(record: Row) {
  const ws = record.workspaceState;
  const city = !schoolWorkspace(record);
  return createDefaultCriteriaReviewList().filter(({ criterionId: id }) => {
    const grade = ws?.criterionConclusions?.[id];
    if (grade?.stage === 'CITY' && grade.conclusion === 'fail') return true;
    if (!city || grade?.stage === 'SCHOOL') return false;
    const criterion = rows(record.criteriaReview).find(r => r.criterionId === id);
    return grade?.conclusion === 'fail' ||
      ['unsuitable', 'rejected'].includes(ws?.criteriaJudgments?.[id]?.status) ||
      ['fail', 'needs_discussion'].includes(criterion?.status) ||
      (criterion?.status === 'reviewed' && /không đạt|chưa đạt|không đủ điều kiện/i.test(criterion.noteSummary));
  });
}

export function inspectCityOutcome(record: Row, student: Row) {
  const result = record.finalResultSummary;
  const { requests, unknownStage } = cityRequests(record, student);
  const report = (state: 'ready' | 'conflict' | 'protected' | 'already', ...reasons: string[]) =>
    ({ state, reasons, requests });
  if (result?.isPublished || result?.publishedAt || student.awardedAt || student.decisionCode ||
      ['finalized_recognized', 'finalized_not_recognized'].includes(record.workflowStatus)) {
    return report('protected', 'Hồ sơ đã chốt kết quả hoặc đã công bố.');
  }
  const failed = failedCriteria(record);
  if (result?.outcome === 'recognized' && record.reviewedCriteriaCount === 5 && !failed.length && !requests.length) {
    return report('already', 'Đã đạt 5/5 và có kết luận Đạt.');
  }
  if (result?.outcome || ['recognized', 'not_recognized'].includes(student.status)) {
    return report('protected', 'Hồ sơ đã có kết luận riêng, cần Hội đồng kiểm tra.');
  }
  if (unknownStage && record.currentReviewStage !== 'SCHOOL') {
    return report('protected', 'Cần kiểm tra cấp gửi yêu cầu bổ sung trước khi xác nhận.');
  }
  const reasons = failed.map(c => c.criterionName + ' chưa đạt hoặc cần xem xét.');
  if (requests.length) reasons.push('Còn ' + requests.length + ' yêu cầu bổ sung cấp ĐHĐN chưa hoàn tất.');
  return report(reasons.length ? 'conflict' : 'ready', ...reasons);
}

function affectedScopes(ws: Row, ids: string[]) {
  const closing = rows(ws.supplementRequests).filter(r => ids.includes(r.id));
  return Object.entries<Row>(ws.scopeRecords || {}).filter(([, item]) =>
    ['needs_supplement', 'supplement_returned'].includes(item.status) && closing.some(r =>
      r.declarationId ? item.declarationId === r.declarationId :
        r.requirementId && item.requirementId === r.requirementId && !item.declarationId));
}

function completeWorkspace(record: Row, actor: Officer, time: string, ids: string[], requests: Row[]) {
  const ws = record.workspaceState || {};
  const criteria = createDefaultCriteriaReviewList().map(c => c.criterionId);
  const conclusions = criteria.map(criterionId => [criterionId, {
    criterionId, stage: 'CITY', conclusion: 'pass', actorId: actor.id,
    actorName: actor.name, actorRole: role, concludedAt: time,
  }]);
  const history = {
    id: 'hist-complete-' + time, timestamp: time, actorName: actor.name, actorRoleLabel: role,
    description: 'Đã xác nhận 5/5 tiêu chí và kết luận Đạt.' +
      (ids.length ? ' Đã kết thúc ' + ids.length + ' yêu cầu bổ sung cấp ĐHĐN.' : ''),
    scopeBadge: 'Hoàn tất xét', tone: 'green',
  };
  return {
    ...ws, applicationId: record.applicationId, reviewStage: 'CITY', hasStartedReview: true,
    ...(schoolWorkspace(record) && !ws.schoolGradeSnapshot && {
      schoolGradeSnapshot: select(ws, ['criterionConclusions', 'criterionCompletedMap', 'criteriaJudgments']),
    }),
    workflowStatus: 'ready_for_finalization', isReviewCompleted: true,
    startedAt: ws.startedAt || time, completedAt: time, lastReviewedAt: time,
    isCitySupplementWindowClosed: true, supplementRequests: requests,
    scopeRecords: { ...ws.scopeRecords, ...Object.fromEntries(affectedScopes(ws, ids).map(([key, item]) =>
      [key, { ...item, status: 'suitable', reviewedAt: time }])) },
    criterionCompletedMap: Object.fromEntries(criteria.map(id => [id, true])),
    criterionConclusions: Object.fromEntries(conclusions),
    ...(ws.criteriaJudgments && { criteriaJudgments: Object.fromEntries(criteria.map(id =>
      [id, { status: 'suitable', updatedBy: actor.name, reviewerNote: 'Đạt' }])) }),
    historyEvents: [history, ...rows(ws.historyEvents)],
  };
}

export function applyCityOutcome(
  record: Row, student: Row, actor: Officer, now: Date, confirmConflict: boolean
): { record: Row; student: Row } {
  const inspection = inspectCityOutcome(record, student);
  if (inspection.state !== 'ready' && !(inspection.state === 'conflict' && confirmConflict)) {
    throw new Error(inspection.reasons.join(' '));
  }
  const time = now.toISOString();
  const ids = inspection.requests.map(r => r.id);
  const close = (r: Row) => {
    const request = inspection.requests.find(item => item.id === r.id);
    return request && open(r) ? {
      ...r, status: 'completed', staffStatus: 'closed', completedAt: time,
      resolutionStatus: request.returned ? 'RESOLVED_SATISFIED' : 'CANCELLED',
    } : r;
  };
  const nextStudent = {
    ...student, status: 'all_reviewed', reviewStage: 'COMMITTEE',
    ...(ids.length && { supplementRequests: rows(student.supplementRequests).map(close) }),
  };
  const requests = rows(record.workspaceState?.supplementRequests).map(r => {
    const closed = close(r);
    const copy = rows(student.supplementRequests).find(s => s.id === r.id);
    return closed !== r && !r.responses?.length && copy?.responses?.length
      ? { ...closed, responses: copy.responses } : closed;
  });
  const note = 'Đã hoàn tất xét 5/5 tiêu chí. Kết luận Đạt.';
  const nextRecord = {
    ...record, currentReviewStage: 'CITY', workflowStatus: 'ready_for_finalization',
    ...(schoolWorkspace(record) && !record.schoolReviewSummary?.criteriaReviewSnapshot && {
      schoolReviewSummary: { ...record.schoolReviewSummary, criteriaReviewSnapshot: record.criteriaReview },
    }),
    reviewedCriteriaCount: 5, totalCriteriaCount: 5,
    criteriaReview: createDefaultCriteriaReviewList().map(c => ({
      ...c, ...rows(record.criteriaReview).find(r => r.criterionId === c.criterionId),
      status: 'reviewed', noteSummary: 'Đạt yêu cầu tiêu chí',
    })),
    assignment: record.assignment ? { ...record.assignment, status: 'completed' } : null,
    workspaceState: completeWorkspace(record, actor, time, ids, requests),
    supplementSummary: { requestCount: record.supplementSummary?.requestCount ?? requests.length, activeStatus: null },
    committeeSummary: {
      queueCategory: 'ready_for_finalization', officerSummaryNote: note,
      submittedToCommitteeAt: record.committeeSummary?.submittedToCommitteeAt || time,
    },
    finalResultSummary: { isPublished: false, outcome: 'recognized', decidedAt: time, decidedBy: actor.name },
    studentApplication: submittedApplication(nextStudent),
    latestOperationalNote: note, updatedAt: time, updatedSortKey: now.getTime(),
  };
  return { record: nextRecord, student: nextStudent };
}

const recordFields = ['currentReviewStage', 'workflowStatus', 'reviewedCriteriaCount', 'totalCriteriaCount',
  'criteriaReview', 'committeeSummary', 'finalResultSummary', 'latestOperationalNote'];
const workspaceFields = ['reviewStage', 'hasStartedReview', 'workflowStatus', 'isReviewCompleted',
  'startedAt', 'completedAt', 'lastReviewedAt', 'isCitySupplementWindowClosed',
  'criterionCompletedMap', 'criterionConclusions', 'criteriaJudgments'];
const lifecycle = ['status', 'staffStatus', 'completedAt', 'resolutionStatus'];
const select = (row: Row, keys: string[]): Row => Object.fromEntries(keys.map(key => [key, row[key]]));

// Keep only fields changed by confirmation. Responses, evidence, school snapshots,
// drafts and review history remain in their respective live records.
export function captureCityReview(record: Row, student: Row) {
  const ws = record.workspaceState || {};
  const ids = cityRequests(record, student).requests.map(r => r.id);
  const previous = (list: unknown) => rows(list).filter(r => ids.includes(r.id) && open(r))
    .map(r => select(r, ['id', ...lifecycle]));
  const summary = record.supplementSummary;
  return {
    applicationId: String(record.applicationId),
    record: select(record, recordFields), assignmentStatus: record.assignment?.status,
    workspace: select(ws, workspaceFields),
    student: select(student, ['status', 'reviewStage']),
    scopes: affectedScopes(ws, ids).map(([key, row]) => ({ key, ...select(row, ['status', 'reviewedAt']) })),
    staffRequests: previous(ws.supplementRequests), studentRequests: previous(student.supplementRequests),
    summary: summary && select(summary, ['requestCount', 'activeStatus', 'waitingDays', 'returnedDaysAgo']),
    latestId: summary?.latestRequest?.id,
  };
}

export function restoreCityReview(
  record: Row, student: Row, snapshot: ReturnType<typeof captureCityReview>, now = new Date()
): { record: Row; student: Row } {
  if (snapshot.applicationId !== record.applicationId || (student.applicationId && snapshot.applicationId !== student.applicationId) ||
      inspectCityOutcome(record, student).state !== 'already') {
    throw new Error('Không thể hoàn tác kết quả đã thay đổi hoặc đã công bố.');
  }
  const time = now.toISOString();
  const ws = record.workspaceState;
  const restore = (list: unknown, prior: Row[]) => rows(list).map(r => {
    const saved = prior.find(s => s.id === r.id);
    return saved ? { ...r, ...select(saved, lifecycle) } : r;
  });
  const requests = restore(ws.supplementRequests, snapshot.staffRequests);
  const nextStudent = { ...student, ...snapshot.student,
    supplementRequests: restore(student.supplementRequests, snapshot.studentRequests) };
  const history = { id: 'hist-undo-' + time, timestamp: time, actorName: record.finalResultSummary.decidedBy,
    actorRoleLabel: role, description: 'Đã hoàn tác xác nhận Đạt và khôi phục trạng thái xét trước đó.', tone: 'amber' };
  const nextRecord = {
    ...record, ...select(snapshot.record, recordFields),
    assignment: record.assignment ? { ...record.assignment, status: snapshot.assignmentStatus } : null,
    workspaceState: {
      ...ws, ...select(snapshot.workspace, workspaceFields),
      reviewStage: snapshot.workspace.reviewStage || snapshot.record.currentReviewStage || 'CITY',
      criterionCompletedMap: snapshot.workspace.criterionCompletedMap || {},
      scopeRecords: { ...ws.scopeRecords, ...Object.fromEntries(snapshot.scopes.map(({ key, ...saved }) =>
        [key, { ...ws.scopeRecords[key], ...select(saved, ['status', 'reviewedAt']) }])) },
      supplementRequests: requests, historyEvents: [history, ...rows(ws.historyEvents)],
    },
    supplementSummary: snapshot.summary && { ...snapshot.summary,
      latestRequest: [...requests, ...nextStudent.supplementRequests].find(r => r.id === snapshot.latestId) },
    studentApplication: submittedApplication(nextStudent),
    updatedAt: time, updatedSortKey: now.getTime(),
  };
  return { record: nextRecord, student: nextStudent };
}

// PostgreSQL jsonb reorders keys and hydration adds presentation fields and
// reorders replies. Neither should invalidate an otherwise unchanged review.
export function cityReviewFingerprint(record: Row, student: Row) {
  const byId = (a: Row, b: Row) => String(a.id).localeCompare(String(b.id));
  const requests = (list: unknown) => rows(list).map(r => ({
    id: r.id, status: open(r) ? r.staffStatus || r.status : 'closed',
    message: r.message, explanation: r.studentExplanation,
    responses: rows(r.responses).map(reply =>
      select(reply, ['id', 'respondedAt', 'explanationNote', 'attachedEvidenceIds'])).sort(byId),
  })).sort(byId);
  const evidence = rows(student.criteria).flatMap(collectCriterionDeclarations)
    .map(d => [d.id, rows(d.evidenceFiles).map(f => f.id)]).sort();
  const data = {
    review: select(record, recordFields), workspace: select(record.workspaceState || {}, workspaceFields),
    scopes: record.workspaceState?.scopeRecords, evidenceReviews: record.workspaceState?.evidenceRecords,
    assignment: record.assignment?.officerId, stage: student.reviewStage, status: student.status,
    studentRequests: requests(student.supplementRequests), staffRequests: requests(record.workspaceState?.supplementRequests),
    evidence,
  };
  const canonical = JSON.stringify(data, (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value) ? select(value, Object.keys(value).sort()) : value);
  return createHash('sha256').update(canonical).digest('hex');
}
