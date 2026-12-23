/**
 * 5TOT Đại học Đà Nẵng — Individual Application Domain Synchronization Service
 *
 * Single Source of Truth (SSOT) domain synchronization helpers between
 * student-facing Individual Applications (`portalState.studentApplications`)
 * and staff/officer/committee review records (`portalState.individualStaffRecords`).
 */

import {
  SCHOOL_UNIT_MAP,
  createDefaultCriteriaReviewList,
  portalState,
  savePortalStateToDisk,
  isTestRuntime,
  isLegacyMockOrTestAppId,
  isNonUdnInstitutionRecord,
  inferInstitutionIdFromName,
} from './domainPortal.state';
import { hasSeenReturn, legacyRequestId, mergeSavedSchoolSupplementRequests } from './domainPortal.schoolSupplementSync';
import { isWaiting, matchesSchoolAlias, requestAliases } from './domainPortal.supplementTarget';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function collectCriterionDeclarations(crit: Record<string, any> | undefined): Record<string, any>[] {
  if (!crit) return [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const byId = new Map<string, Record<string, any>>();
  const pushDecls = (reqs: unknown) => {
    if (!Array.isArray(reqs)) return;
    for (const r of reqs) {
      if (r && Array.isArray(r.declarations)) {
        for (const d of r.declarations) {
          if (d && typeof d === 'object') {
            const key = d.id || `${r.id}-${byId.size}`;
            byId.set(key, d);
          }
        }
      }
    }
  };
  if (Array.isArray(crit.groups)) {
    for (const g of crit.groups) {
      pushDecls(g?.requirements);
    }
  }
  pushDecls(crit.requirements);
  return Array.from(byId.values());
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function resolveSchoolMappingForApp(app: Record<string, any>): {
  instId: string;
  unitId: string;
  unitName: string;
  instName: string;
} {
  const unitMatchInstId = Object.entries(SCHOOL_UNIT_MAP).find(
    ([, v]) => v.unitId === app.schoolReviewUnitId
  )?.[0];
  if (unitMatchInstId && unitMatchInstId !== 'inst-dut') {
    return { instId: unitMatchInstId, ...SCHOOL_UNIT_MAP[unitMatchInstId] };
  }

  const inferredFromAppNames =
    inferInstitutionIdFromName(app.student?.university) ||
    inferInstitutionIdFromName(app.trainingInstitutionName) ||
    inferInstitutionIdFromName(app.applicantProfileSnapshot?.institutionName) ||
    inferInstitutionIdFromName(app.schoolReviewUnitName);
  if (inferredFromAppNames && inferredFromAppNames !== 'inst-dut' && SCHOOL_UNIT_MAP[inferredFromAppNames]) {
    return { instId: inferredFromAppNames, ...SCHOOL_UNIT_MAP[inferredFromAppNames] };
  }

  const studentCode = String(
    app.student?.studentId ||
      app.student?.studentCode ||
      String(app.applicationId || '').replace(/^APP-\d{4}-DN-/, '')
  ).trim();
  const studentEmail = String(
    app.student?.email || app.applicantProfileSnapshot?.email || ''
  )
    .trim()
    .toLowerCase();
  const regStudent =
    (studentEmail ? portalState.registeredStudents.get(studentEmail) : undefined) ||
    Array.from(portalState.registeredStudents.values()).find(
      (st) =>
        (studentEmail && st.email.toLowerCase() === studentEmail) ||
        (studentCode && st.studentCode.toUpperCase() === studentCode.toUpperCase())
    );
  const regInstId =
    inferInstitutionIdFromName(regStudent?.institutionName || regStudent?.profile?.institutionName) ||
    regStudent?.institutionId ||
    regStudent?.profile?.institutionId;
  if (regInstId && regInstId !== 'inst-dut' && SCHOOL_UNIT_MAP[regInstId]) {
    return { instId: regInstId, ...SCHOOL_UNIT_MAP[regInstId] };
  }

  const rawInstId =
    app.applicantProfileSnapshot?.institutionId ||
    app.trainingInstitutionId ||
    app.institution?.id ||
    unitMatchInstId ||
    inferredFromAppNames ||
    regInstId ||
    '';
  if (rawInstId && SCHOOL_UNIT_MAP[rawInstId]) {
    return { instId: rawInstId, ...SCHOOL_UNIT_MAP[rawInstId] };
  }
  return { instId: 'inst-dut', ...SCHOOL_UNIT_MAP['inst-dut'] };
}

export function isDraftStudentAppStatus(
  status?: string | null,
  schoolPreliminaryStatus?: string | null
): boolean {
  const s = String(status || '').trim();
  const sp = String(schoolPreliminaryStatus || '').trim();
  if (
    !s ||
    s === 'draft' ||
    s === 'Đang hoàn thiện' ||
    s === 'Đang hoàn thiện hồ sơ' ||
    s === 'Chưa bắt đầu'
  ) {
    return true;
  }
  if (
    sp === 'school_not_submitted' &&
    s !== 'under_review' &&
    s !== 'submitted' &&
    s !== 'supplement_required' &&
    s !== 'supplement_sent' &&
    s !== 'all_reviewed' &&
    s !== 'recognized' &&
    s !== 'not_recognized'
  ) {
    return true;
  }
  return false;
}

export function syncStaffRecordFromStudentApplication(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  app: Record<string, any>,
  options?: { createIfMissing?: boolean; markSubmitted?: boolean; updateState?: boolean }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Record<string, any> | null {
  const appId = app.applicationId;
  if (!appId) return null;
  if (!isTestRuntime() && isLegacyMockOrTestAppId(appId)) return null;

  const existingIdx = portalState.individualStaffRecords.findIndex(
    (r) => r.applicationId === appId
  );
  if (existingIdx === -1 && !options?.createIfMissing) {
    return null;
  }

  const existing = existingIdx >= 0 ? portalState.individualStaffRecords[existingIdx] : null;
  const mapped = resolveSchoolMappingForApp(app);
  const studentCode =
    app.student?.studentId ||
    app.student?.studentCode ||
    existing?.student?.studentCode ||
    appId.replace(/^APP-\d{4}-DN-/, '');
  const studentFullName =
    app.student?.fullName ||
    app.applicantProfileSnapshot?.fullName ||
    existing?.student?.fullName ||
    'Sinh viên ĐHĐN';
  const studentEmail =
    app.student?.email ||
    app.applicantProfileSnapshot?.email ||
    existing?.student?.email ||
    `${studentCode}@sv.udn.vn`;

  let totalDecl = 0;
  let totalEv = 0;
  const baseCriteriaReview = existing?.criteriaReview || createDefaultCriteriaReviewList();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const updatedCriteriaReview = baseCriteriaReview.map((cr: Record<string, any>) => {
    const matchingCrit = (app.criteria || []).find(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (c: Record<string, any>) => c.id === cr.criterionId
    );
    const allDecls = collectCriterionDeclarations(matchingCrit);
    const evCount = allDecls.reduce(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (sum: number, d: Record<string, any>) => sum + (d.evidenceFiles?.length || 0),
      0
    );
    totalDecl += allDecls.length;
    totalEv += evCount;
    return {
      ...cr,
      declaredCount: allDecls.length,
      evidenceCount: evCount,
    };
  });

  if (Array.isArray(app.otherAchievements)) {
    totalDecl += app.otherAchievements.length;
    for (const d of app.otherAchievements) {
      totalEv += Array.isArray(d?.evidenceFiles) ? d.evidenceFiles.length : 0;
    }
  }

  const baseSnapshot = app.applicantProfileSnapshot || existing?.applicantProfileSnapshot || {
    fullName: studentFullName,
    gender: 'Nam',
    dateOfBirth: '15/05/2004',
    ethnicity: 'Kinh',
    academicYearNumber: 3,
    educationLevel: 'Đại học',
    className: app.student?.class || '22CLC1',
    homeProvince: 'Thành phố Đà Nẵng',
    institutionId: mapped.instId,
    institutionName: mapped.instName,
    unionPosition: 'Đoàn viên',
    politicalStatus: 'Đoàn viên',
    phoneNumber: '',
    email: studentEmail,
  };
  const resolvedSnapshot = {
    ...baseSnapshot,
    institutionId: mapped.instId,
    institutionName: baseSnapshot.institutionName || mapped.instName,
  };
  app.applicantProfileSnapshot = resolvedSnapshot;
  const resolvedUnitId =
    mapped.unitId !== 'unit-dut'
      ? mapped.unitId
      : app.schoolReviewUnitId || existing?.schoolReviewUnitId || mapped.unitId;
  const resolvedUnitName =
    mapped.unitId !== 'unit-dut'
      ? mapped.unitName
      : app.schoolReviewUnitName || existing?.schoolReviewUnitName || mapped.unitName;
  app.schoolReviewUnitId = resolvedUnitId;
  app.schoolReviewUnitName = resolvedUnitName;
  app.trainingInstitutionName = app.trainingInstitutionName || mapped.instName;

  const nowFormatted = new Date().toLocaleDateString('vi-VN');
  const isDraftApp =
    !options?.markSubmitted &&
    isDraftStudentAppStatus(app.status, app.schoolPreliminaryStatus);
  const resolvedPrelimStatus = options?.markSubmitted
    ? 'pending_intake'
    : existing?.schoolPreliminaryStatus &&
      existing.schoolPreliminaryStatus !== 'school_not_submitted'
    ? existing.schoolPreliminaryStatus
    : app.schoolPreliminaryStatus &&
      app.schoolPreliminaryStatus !== 'school_not_submitted'
    ? app.schoolPreliminaryStatus
    : 'pending_intake';

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { pendingRevision: _pendingRevision, ...reviewSnapshot } = app;
  const staffRec: Record<string, any> = {
    ...(existing || {
      applicationId: appId,
      schoolYear: app.season || 'Năm học 2025–2026',
      levelLabel: app.level || 'Cấp Đại học Đà Nẵng',
      submittedAt: app.submittedAt || nowFormatted,
      submittedDateSortKey: new Date().toISOString(),
      internalDeadline: '10/11/2026',
      eligibilityStatus: 'verified',
      eligibilityLabel: 'Đủ điều kiện nộp hồ sơ',
      currentReviewStage: app.reviewStage || 'SCHOOL',
      schoolPreliminaryStatus: resolvedPrelimStatus,
      schoolRecommendation: app.schoolRecommendation || 'pending',
      workflowStatus: 'unassigned',
      assignment: null,
      reviewedCriteriaCount: 0,
      totalCriteriaCount: 5,
      supplementSummary: {
        requestCount: Array.isArray(app.supplementRequests) ? schoolRequestsForDisplay(app.supplementRequests).length : 0,
        activeStatus: null,
      },
      committeeSummary: null,
      finalResultSummary: null,
      latestOperationalNote: isDraftApp
        ? `Hồ sơ sinh viên trên hệ thống (${totalDecl} nội dung, ${totalEv} minh chứng)`
        : `Sinh viên đã nộp hồ sơ về ${resolvedUnitName}`,
    }),
    applicationId: appId,
    submittedAt: app.submittedAt || existing?.submittedAt || nowFormatted,
    schoolPreliminaryStatus: resolvedPrelimStatus,
    student: {
      fullName: studentFullName,
      studentCode,
      email: studentEmail,
    },
    applicantProfileSnapshot: resolvedSnapshot,
    institution: {
      id: mapped.instId,
      officialName: app.trainingInstitutionName || mapped.instName,
    },
    schoolReviewUnitId: resolvedUnitId,
    schoolReviewUnitName: resolvedUnitName,
    criteriaReview: updatedCriteriaReview,
    totalDeclarations: totalDecl,
    totalEvidence: totalEv,
    studentApplication: reviewSnapshot,
    updatedAt: 'Vừa cập nhật',
    updatedSortKey: Date.now(),
  };

  if (options?.markSubmitted) {
    staffRec.currentReviewStage =
      existing?.currentReviewStage && existing.currentReviewStage !== 'SCHOOL'
        ? existing.currentReviewStage
        : 'SCHOOL';
    staffRec.schoolPreliminaryStatus =
      existing?.schoolPreliminaryStatus &&
      existing.schoolPreliminaryStatus !== 'school_not_submitted'
        ? existing.schoolPreliminaryStatus
        : 'pending_intake';
    staffRec.submittedAt = app.submittedAt || nowFormatted;
    staffRec.submittedDateSortKey = app.submissionRecordedAt || existing?.submittedDateSortKey || new Date().toISOString();
    staffRec.latestOperationalNote = `Sinh viên đã cập nhật và gửi hồ sơ về ${staffRec.schoolReviewUnitName}`;
  }

  if (options?.updateState !== false) {
    if (existingIdx >= 0) portalState.individualStaffRecords[existingIdx] = staffRec;
    else portalState.individualStaffRecords.unshift(staffRec);
  }

  return staffRec;
}

export function ensureAllSubmittedApplicationsHaveStaffRecords(): void {
  let didRepair = false;
  if (!isTestRuntime()) {
    for (const [appId, app] of Object.entries(portalState.studentApplications)) {
      if (isLegacyMockOrTestAppId(appId) || isNonUdnInstitutionRecord(app)) {
        delete portalState.studentApplications[appId];
        didRepair = true;
      }
    }
    const prevStaffLen = portalState.individualStaffRecords.length;
    portalState.individualStaffRecords = portalState.individualStaffRecords.filter((r) => {
      if (isLegacyMockOrTestAppId(r?.applicationId) || isNonUdnInstitutionRecord(r)) {
        return false;
      }
      if (r?.schoolPreliminaryStatus === 'school_not_submitted') {
        r.schoolPreliminaryStatus = 'pending_intake';
        didRepair = true;
      }
      return true;
    });
    if (portalState.individualStaffRecords.length !== prevStaffLen) {
      didRepair = true;
    }
    const prevColLen = portalState.collectiveApplications.length;
    portalState.collectiveApplications = portalState.collectiveApplications.filter(
      (c) => !isLegacyMockOrTestAppId(c?.id || c?.applicationId) && !isNonUdnInstitutionRecord(c)
    );
    if (portalState.collectiveApplications.length !== prevColLen) {
      didRepair = true;
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const staffByAppId = new Map<string, Record<string, any>>();
  for (const r of portalState.individualStaffRecords) {
    if (r?.applicationId) {
      staffByAppId.set(String(r.applicationId), r);
    }
  }

  for (const app of Object.values(portalState.studentApplications)) {
    if (!app || !app.applicationId) continue;
    const existingRec = staffByAppId.get(String(app.applicationId));
    const mapped = resolveSchoolMappingForApp(app);
    const needsUnitFix =
      existingRec &&
      mapped.unitId !== 'unit-dut' &&
      existingRec.schoolReviewUnitId === 'unit-dut';
    const needsStatusFix =
      existingRec &&
      (!existingRec.schoolPreliminaryStatus ||
        existingRec.schoolPreliminaryStatus === 'school_not_submitted');
    if (!existingRec || needsUnitFix || needsStatusFix) {
      const synced = syncStaffRecordFromStudentApplication(app, { createIfMissing: true });
      if (synced) {
        staffByAppId.set(String(app.applicationId), synced);
      }
      didRepair = true;
    }
  }

  if (didRepair) {
    savePortalStateToDisk();
  }
}

export function collectAddedEvidenceForScope(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  stuApp: Record<string, any> | undefined,
  criterionId?: string,
  requirementId?: string,
  declarationId?: string
): { names: string[]; ids: string[] } {
  if (!stuApp || !Array.isArray(stuApp.criteria)) {
    return { names: [], ids: [] };
  }
  const names: string[] = [];
  const ids: string[] = [];
  const inspectReqList = (reqs: unknown) => {
    if (!Array.isArray(reqs)) return;
    for (const r of reqs) {
      if (!r || typeof r !== 'object') continue;
      if (requirementId && r.id && r.id !== requirementId) continue;
      for (const d of r.declarations || []) {
        if (!d || typeof d !== 'object') continue;
        if (declarationId && d.id && d.id !== declarationId) continue;
        for (const ef of d.evidenceFiles || []) {
          if (ef?.isNewlyAddedSupplement) {
            if (ef.name && !names.includes(ef.name)) {
              names.push(ef.name);
            }
            if (ef.id && !ids.includes(ef.id)) {
              ids.push(ef.id);
            }
          }
        }
      }
    }
  };
  for (const crit of stuApp.criteria) {
    if (criterionId && crit.id !== criterionId) continue;
    inspectReqList(crit.requirements);
    if (Array.isArray(crit.groups)) {
      for (const g of crit.groups) {
        inspectReqList(g?.requirements);
      }
    }
  }
  return { names, ids };
}

type SupplementRow = Record<string, any> & { [legacyRequestId]?: string };

export function schoolRequestsForDisplay<T extends SupplementRow>(rows: T[]): T[] {
  const aliases = new Set(rows.map(r => r[legacyRequestId]).filter(Boolean));
  return rows.filter(r => !aliases.has(r.id) || !(isWaiting(r) || r.staffStatus === 'student_returned'));
}

export function countWaitingSupplements(student: unknown, staff?: unknown): number {
  return schoolRequestsForDisplay(mergeSavedSchoolSupplementRequests([], student, staff)).filter(isWaiting).length;
}

// Keep both IDs in server snapshots for older student forms and recall verification.
export function schoolRecordForDisplay(
  record: Record<string, any>, submittedRequests: unknown = record.studentApplication?.supplementRequests
) {
  if (record.currentReviewStage !== 'SCHOOL') return record;
  const project = (copy: Record<string, any>) => Array.isArray(copy?.supplementRequests)
    ? { ...copy, supplementRequests: schoolRequestsForDisplay(copy.supplementRequests) } : copy;
  const ws = record.workspaceState;
  const staffRequests = Array.isArray(ws?.supplementRequests) ? ws.supplementRequests : [];
  const existing = new Set(staffRequests.map((r: SupplementRow) => r.id));
  // Include requests that can block a save, even if the staff snapshot missed
  // the original send. Do not import student-only historical returns for review.
  const requests = Array.isArray(submittedRequests) && submittedRequests.length
    ? mergeSavedSchoolSupplementRequests([], staffRequests, submittedRequests).filter(r =>
        existing.has(r.id) || (r.originatingReviewStage !== 'CITY' &&
          (isWaiting(r) || r.resolutionStatus === 'CANCELLED')))
    : staffRequests;
  return {
    ...record,
    workspaceState: requests.length ? {
      applicationId: record.applicationId, reviewStage: 'SCHOOL', scopeRecords: {},
      criterionCompletedMap: {}, historyEvents: [], ...ws, supplementRequests: schoolRequestsForDisplay(requests),
    } : ws,
    studentApplication: project(record.studentApplication),
  };
}

// Only reconcile lifecycle fields on known copies. Keep the officer's notes.
export function syncWaitingSchoolCopies(staff: SupplementRow[], hydrated: SupplementRow[], sources: SupplementRow[]) {
  const result = new Map(staff.map(r => [r.id, r]));
  if (result.size !== staff.length) return staff;
  const byId = new Map(hydrated.map(r => [r.id, r]));
  const schoolIds = new Set(sources.filter(r => r.stage === 'SCHOOL').map(r => r.id));
  const copies = [...new Map([...hydrated, ...staff].map(r => [r.id, r])).values()];
  const pairs = requestAliases(copies, sources);
  for (const [key, current] of result) {
    if (!schoolIds.has(key) && !pairs.has(key)) continue;
    const next = byId.get(key);
    if (!next || next.status !== 'completed' || next.staffStatus === 'waiting_student' ||
        current.resolutionStatus || current.originatingReviewStage === 'CITY') continue;
    const unseen = next.staffStatus === 'student_returned' && next.responses?.length && !hasSeenReturn(next, current);
    if (!['waiting_student', 'student_returned'].includes(current.staffStatus) &&
        !(current.staffStatus === 'resumed_review' && unseen)) continue;
    result.set(key, {
      ...current, status: next.status, staffStatus: next.staffStatus,
      ...(next.responses?.length && { responses: next.responses }),
      ...(next[legacyRequestId] && { [legacyRequestId]: next[legacyRequestId] }),
      ...(next.resolutionStatus && { resolutionStatus: next.resolutionStatus }),
    });
  }
  for (const [legacyId, id] of pairs) {
    const canonical = byId.get(id);
    if (!canonical || !byId.has(legacyId)) continue;
    if (canonical[legacyRequestId] === legacyId && result.get(legacyId)?.staffStatus === 'waiting_student') {
      const current = result.get(id);
      if (!current) result.set(id, canonical);
      else if (isWaiting(current)) result.set(id, { ...current, [legacyRequestId]: legacyId });
    }
  }
  return result.size !== staff.length || staff.some(r => result.get(r.id) !== r) ? [...result.values()] : staff;
}

export function reviewedSchoolCriteria(criteria: SupplementRow[], workspace: SupplementRow,
  previous: SupplementRow[], next: SupplementRow[]) {
  const resumed = new Set(next.filter(r => r.staffStatus === 'resumed_review' &&
    previous.some(p => p.id === r.id && p.staffStatus === 'student_returned')).map(r => r.criterionId));
  if (!resumed.size || !Array.isArray(criteria)) return criteria;
  return criteria.map(c => c.status === 'supplement_returned' && resumed.has(c.criterionId) &&
    workspace.criterionConclusions?.[c.criterionId]?.conclusion === 'pass' &&
    !next.some(r => r.criterionId === c.criterionId && (isWaiting(r) || r.staffStatus === 'student_returned'))
    ? { ...c, status: 'reviewed' } : c);
}

export function syncWaitingSchoolSummary(summary: SupplementRow, previous: SupplementRow[], next: SupplementRow[]) {
  if (!summary || previous === next) return summary;
  const visible = schoolRequestsForDisplay(next);
  const counted = visible.length < next.length ? { ...summary, requestCount: visible.length } : summary;
  const id = summary.latestRequest?.id;
  if (!['waiting_student', 'student_returned'].includes(summary.activeStatus) ||
      !previous.some(r => r.id === id && r.staffStatus === summary.activeStatus) ||
      visible.some(r => r.id === id && r.staffStatus === summary.activeStatus)) return counted;
  const latest = visible.find(r => r.staffStatus === 'waiting_student' || isWaiting(r))
    || visible.find(r => r.staffStatus === 'student_returned');
  return { ...counted, activeStatus: latest ? latest.staffStatus || 'waiting_student' : null, latestRequest: latest };
}

// A legacy "resumed" flag may predate the student's response. Require the actual
// school completion event after the last reply, not just a cached 5/5 counter.
export function confirmedAfterReturn(workspace: SupplementRow | undefined, source: SupplementRow): boolean {
  if (workspace?.reviewStage !== 'SCHOOL' || !workspace.completedAt || !source.responses?.length) return false;
  if (!Array.isArray(workspace.historyEvents)) return false;
  const event = workspace.historyEvents.find((e: SupplementRow) => /^hist-(complete|reopen)-\d{13}$/.test(e.id));
  if (!event?.id.startsWith('hist-complete-') || event.timestamp !== workspace.completedAt) return false;
  const completedAt = Number(event.id.slice('hist-complete-'.length));
  return source.responses.every((r: SupplementRow) => new Date(r.respondedAt).getTime() < completedAt) &&
    ['ethics', 'academic', 'physical', 'volunteer', 'integration'].every(key =>
      workspace.criterionCompletedMap?.[key] === true && workspace.criterionConclusions?.[key]?.stage === 'SCHOOL' &&
      workspace.criterionConclusions[key].conclusion === 'pass');
}

export function mergePortalSupplementRequests(
  portal: Record<string, any>[] = [],
  relational: Record<string, any>[],
  sources: Record<string, any>[] = [],
  staff: SupplementRow[] = [],
  workspace?: SupplementRow
): Record<string, any>[] {
  // A pre-migration staff decision may exist only under the local ID in the workspace.
  const candidates = [...new Map([...portal, ...staff].map(row => [row.id, row])).values()];
  const pairs = requestAliases(candidates, sources);
  for (const [legacyId, id] of pairs) {
    const source = sources.find(r => r.id === id);
    if (!source || [...portal, ...staff].some(r => r.id === legacyId && (
      !matchesSchoolAlias(r, source) ||
      (r.requestingOfficerId && source.requestedByUserId && r.requestingOfficerId !== source.requestedByUserId) ||
      (r.requestingReviewUnitId && workspace?.reviewUnitId && r.requestingReviewUnitId !== workspace.reviewUnitId)
    ))) pairs.delete(legacyId);
  }
  const decisions = staff.filter(row => pairs.has(row.id) && row.status === 'completed' &&
    ['closed', 'student_returned', 'resumed_review'].includes(row.staffStatus));
  const savedRows = decisions.length ? mergeSavedSchoolSupplementRequests([], portal, decisions) : portal;
  const requests = new Map<string, SupplementRow>(savedRows.map((request) => [request.id, request]));
  for (const request of relational) {
    const { [legacyRequestId]: _previousAlias, ...saved } = requests.get(request.id) || {};
    const confirmedReturn = saved.staffStatus === 'student_returned' ||
      (saved.status === 'completed' && saved.staffStatus !== 'waiting_student');
    const alreadyReviewed = saved.staffStatus === 'resumed_review' && request.staffStatus === 'student_returned' &&
      (!request.responses?.length || hasSeenReturn(request, saved) || (!saved.responses?.length &&
        request.responses.every((reply: SupplementRow) => Date.parse(reply.respondedAt) <= Date.parse(saved.reviewedReturnAt))));
    const keepLifecycle = (confirmedReturn && request.status === 'active') || alreadyReviewed;
    const merged = keepLifecycle ? { ...request, ...saved } : { ...saved, ...request };
    const responses = request.responses?.length ? request.responses : saved.responses;
    requests.set(request.id, responses?.length ? { ...merged, responses } : merged);
  }

  // Compare raw creation times before display formatting loses milliseconds. Keep both
  // histories and the actual return for review, retiring only its waiting duplicate.
  const byId = new Map(sources.map((source) => [source.id, source]));
  for (const [legacyId, id] of pairs) {
    const source = byId.get(id);
    const legacy = requests.get(legacyId);
    const canonical = requests.get(id);
    if (!source || !legacy || !canonical || byId.has(legacyId)) continue;
    if (source.status === 'RESUBMITTED' && canonical.staffStatus === 'student_returned' &&
        legacy.status === 'completed' && legacy.staffStatus === 'resumed_review' &&
        hasSeenReturn(source, staff.find(r => r.id === id)) && confirmedAfterReturn(workspace, source)) {
      requests.set(id, { ...canonical, status: 'completed', staffStatus: 'resumed_review', completedAt: workspace?.completedAt });
    } else if (source.status === 'RESUBMITTED' && canonical.staffStatus === 'student_returned' &&
        legacy.staffStatus === 'student_returned') {
      requests.set(id, { ...canonical, [legacyRequestId]: legacyId });
    } else if (source.status === 'OPEN' && source.responses?.length === 0 && isWaiting(canonical)) {
      if (legacy.status === 'completed' && ['closed', 'resumed_review', 'student_returned'].includes(legacy.staffStatus)) {
        const staffStatus = canonical.responses?.length ? 'student_returned' : 'closed';
        requests.set(id, { ...canonical, status: 'completed', staffStatus });
      } else if (isWaiting(legacy)) {
        requests.set(id, { ...canonical, [legacyRequestId]: legacyId });
      }
    } else if (source.status !== 'OPEN' && canonical.status === 'completed' &&
               (isWaiting(legacy) || legacy.staffStatus === 'waiting_student')) {
      requests.set(legacyId, {
        ...legacy, status: 'completed', staffStatus: 'closed',
        ...(source.status === 'CANCELLED' && { resolutionStatus: 'CANCELLED' }),
      });
    }
  }
  return [...requests.values()];
}
