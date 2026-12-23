/**
 * 5TOT Đại học Đà Nẵng — Staff, School Preliminary, Officer & Committee Review Routes
 *
 * Handles individual application staff listings, school preliminary review,
 * workspace synchronization, forwarding to City, officer assignment,
 * committee decision, and result publication.
 */

import { isDeepStrictEqual } from 'node:util';
import { type Router, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import { requireRole } from '../../shared/middleware/requireRole';
import {
  STAFF_SEED_ACCOUNTS,
  createDefaultCriteriaReviewList,
  portalState,
  savePortalStateToDisk,
  appendPortalAuditLog,
  resolveSessionActor,
  requireAllowedRoles,
  isTestRuntime,
  isLegacyMockOrTestAppId,
  isNonUdnInstitutionRecord,
} from './domainPortal.state';
import {
  collectCriterionDeclarations,
  ensureAllSubmittedApplicationsHaveStaffRecords,
  schoolRecordForDisplay,
  schoolRequestsForDisplay,
} from './domainPortal.individual.sync';
import { ApiError } from '../../shared/errors/apiError';
import { assertNoPortalSubmission } from './domainPortal.submission';
import { isWaiting } from './domainPortal.supplementTarget';
import {
  submittedApplication,
  acknowledgeSchoolReturns,
  mergeSavedSchoolSupplementRequests,
  mergeSchoolReviewStudentApplication,
} from './domainPortal.schoolSupplementSync';
import { asyncHandler } from '../../shared/http/asyncHandler';
import { dbManager } from '../../shared/database/prismaClient';
import { logger } from '../../shared/logging/logger';
import { readOfficialForwardings } from './domainPortal.officialForwarding';

function assertEditableReview(id: string, school: boolean) {
  assertNoPortalSubmission('INDIVIDUAL', id);
  const record = portalState.individualStaffRecords.find(r => r.applicationId === id);
  if (record?.finalResultSummary?.outcome || (school && record?.schoolReviewSummary?.isForwardedToCity)) {
    throw ApiError.conflict('Hồ sơ đã có kết luận hoặc đã chuyển cấp. Vui lòng tải lại hồ sơ.');
  }
}

type ReviewRow = (typeof portalState.individualStaffRecords)[number];

function isWaitingForSchoolSupplement(request: ReviewRow) {
  return request.originatingReviewStage !== 'CITY' && isWaiting(request);
}

function isReturnedSchoolSupplement(request: ReviewRow) {
  return request.originatingReviewStage !== 'CITY' && request.staffStatus === 'student_returned' &&
    !request.resolutionStatus && request.status !== 'cancelled';
}

type SchoolDecision = 'complete' | ((criterionId: string) => boolean);

function rejectPendingSchoolReview(res: Response, current: ReviewRow, requests: ReviewRow[], decision: SchoolDecision) {
  const blocked = requests.some(request => isWaitingForSchoolSupplement(request) &&
    (decision === 'complete' || decision(request.criterionId || request.requirementId)));
  if (blocked) {
    res.status(409).json({
      success: false, errorCode: 'SCHOOL_SUPPLEMENT_PENDING',
      error: 'Còn yêu cầu bổ sung đang chờ sinh viên. Vui lòng chờ phản hồi hoặc thu hồi yêu cầu trước khi chốt.',
    });
    return true;
  }
  if (decision === 'complete' && requests.some(r =>
    isReturnedSchoolSupplement(r) &&
    (r.respondedAt || (Array.isArray(r.responses) && r.responses.length)) &&
    current.workspaceState?.supplementRequests?.some((copy: { id: string }) => copy.id === r.id))) {
    res.status(409).json({
      success: false, errorCode: 'SCHOOL_SUPPLEMENT_REVIEW_REQUIRED',
      error: 'Có phản hồi bổ sung chưa được xét. Vui lòng tải lại hồ sơ và xem phản hồi trước khi chốt.',
    });
    return true;
  }
  return false;
}

function schoolRequestsForDecision(
  res: Response, current: ReviewRow, actor: ReturnType<typeof resolveSessionActor>, decision: SchoolDecision
) {
  if (actor.role !== 'ADMIN' && (actor.role !== 'SCHOOL_OFFICER' || !actor.unitId || actor.unitId !== current.schoolReviewUnitId)) {
    res.status(403).json({ success: false, error: 'Hồ sơ không thuộc đơn vị xét sơ tuyển của bạn.' });
    return;
  }
  if (current.currentReviewStage !== 'SCHOOL') {
    res.status(409).json({ success: false, errorCode: 'REVIEW_STAGE_MISMATCH', error: 'Hồ sơ không ở cấp xét sơ tuyển.' });
    return;
  }
  const student = portalState.studentApplications[current.applicationId] || current.studentApplication;
  const requests = schoolRequestsForDisplay(mergeSavedSchoolSupplementRequests(
    [], student?.supplementRequests, current.workspaceState?.supplementRequests
  ));
  if (!rejectPendingSchoolReview(res, current, requests, decision)) return requests;
}

function staffSession(req: Request) {
  const header = req.headers.authorization;
  const token = header?.startsWith('Bearer ') ? header.slice(7).trim() : undefined;
  return token ? portalState.sessions.get(token) : undefined;
}

function canReadStaffResult(req: Request, record: (typeof portalState.individualStaffRecords)[number]) {
  if (!record.finalResultSummary?.outcome || record.finalResultSummary.isPublished) return true;
  const session = staffSession(req);
  return session?.authenticated && ['CITY_COMMITTEE', 'CITY_MANAGER', 'CITY_OFFICER', 'ADMIN', 'SCHOOL_OFFICER'].includes(session.user.role);
}

const outcomeSchema = z.enum(['recognized', 'not_recognized']);
const publicationSchema = z.object({
  decisionNumber: z.string().trim().max(250),
  decisions: z.array(z.object({
    applicationId: z.string().min(1).max(150),
    outcome: outcomeSchema,
  })).nonempty(),
});

function authorizeCityQueueRequest(req: Request, res: Response): boolean {
  const session = staffSession(req);
  if (!session?.authenticated || session.user.role !== 'CITY_OFFICER') {
    res.status(session?.authenticated ? 403 : 401).json({
      success: false,
      error: 'Yêu cầu phiên đăng nhập của cán bộ thẩm định cấp Đại học Đà Nẵng.',
    });
    return false;
  }
  res.set('Cache-Control', 'private, no-store');
  return true;
}

function projectCityQueueRow(row: (typeof portalState.individualStaffRecords)[number]) {
  const {
    criteria: _criteria,
    otherAchievements: _otherAchievements,
    studentApplication: _studentApplication,
    workspaceState: _workspaceState,
    applicantProfileSnapshot: _applicantProfileSnapshot,
    schoolReviewSummary,
    ...summary
  } = row;
  if (!schoolReviewSummary) return summary;

  const { snapshot: _snapshot, decisionDocumentMetadata, ...schoolSummary } = schoolReviewSummary;
  const { fileUrl: _fileUrl, base64Content: _base64Content, ...documentMetadata } = decisionDocumentMetadata || {};
  return {
    ...summary,
    schoolReviewSummary: {
      ...schoolSummary,
      decisionDocumentMetadata: decisionDocumentMetadata ? documentMetadata : undefined,
    },
  };
}

export function registerIndividualReviewPortalRoutes(router: Router, authenticate?: RequestHandler): void {
  const committeeOnly = [...(authenticate ? [authenticate] : []), requireRole('CITY_COMMITTEE')];
  router.get('/individual/applications', asyncHandler(async (req: Request, res: Response) => {
    const cityQueue = req.query.view === 'city-queue';
    if (cityQueue && !authorizeCityQueueRequest(req, res)) return;
    const session = staffSession(req);
    let lookup: Awaited<ReturnType<typeof readOfficialForwardings>> | undefined;
    let unavailable = false;
    if (session?.authenticated && ['CITY_OFFICER', 'CITY_MANAGER'].includes(session.user.role)) {
      res.set('Cache-Control', 'private, no-store');
      try {
        lookup = await readOfficialForwardings(await dbManager.getClient());
      } catch {
        unavailable = true;
        logger.warn('Could not verify official school forwarding batches for the city queue');
      }
    }

    ensureAllSubmittedApplicationsHaveStaffRecords();
    const enriched = portalState.individualStaffRecords
      .filter(r => canReadStaffResult(req, r))
      .filter(
        (r) =>
          isTestRuntime() ||
          (!isLegacyMockOrTestAppId(r?.applicationId) && !isNonUdnInstitutionRecord(r))
      )
      .map((record) => {
        const row = cityQueue ? projectCityQueueRow(record) : schoolRecordForDisplay({
          ...record,
          studentApplication: submittedApplication(portalState.studentApplications[record.applicationId]),
        });
        return {
          ...row,
          officialSchoolForwarding: unavailable ? null : lookup?.(record.applicationId, record.schoolReviewUnitId),
          schoolPreliminaryStatus: record.schoolPreliminaryStatus === 'school_not_submitted'
            ? 'pending_intake'
            : record.schoolPreliminaryStatus || 'pending_intake',
        };
      });
    res.status(200).json({
      success: true,
      count: enriched.length,
      data: enriched,
    });
  }));

  router.get('/individual/applications/:id', (req: Request, res: Response): void => {
    ensureAllSubmittedApplicationsHaveStaffRecords();
    const record = portalState.individualStaffRecords.find(
      (r) => r.applicationId === req.params.id
    );
    if (!record) {
      res.status(404).json({
        success: false,
        errorCode: 'APPLICATION_NOT_FOUND',
        error: `Không tìm thấy hồ sơ cá nhân ${req.params.id}`,
      });
      return;
    }
    if (record && !canReadStaffResult(req, record)) {
      res.status(403).json({ success: false, error: 'Kết quả chưa công bố.' });
      return;
    }
    res.status(200).json({
      success: true,
      data: schoolRecordForDisplay({
        ...record,
        schoolPreliminaryStatus:
          record.schoolPreliminaryStatus === 'school_not_submitted'
            ? 'pending_intake'
            : record.schoolPreliminaryStatus || 'pending_intake',
        studentApplication: submittedApplication(portalState.studentApplications[record.applicationId]),
      }),
    });
  });

  router.get('/school-review/applications', (req: Request, res: Response): void => {
    const summary = req.query.view === 'summary';
    let unitId = req.query.unitId as string | undefined;
    if (summary) {
      res.set('Cache-Control', 'private, no-store');
      const authHeader = req.headers.authorization;
      const session = authHeader?.startsWith('Bearer ')
        ? portalState.sessions.get(authHeader.slice('Bearer '.length).trim())
        : undefined;
      if (!session?.authenticated) {
        res.status(401).json({ success: false, error: 'Cần đăng nhập để xem hồ sơ sơ tuyển.' });
        return;
      }
      const sessionUnitId = session.user.unitId;
      if (
        session.user.role !== 'SCHOOL_OFFICER' ||
        !sessionUnitId ||
        (unitId !== undefined && unitId !== sessionUnitId)
      ) {
        res.status(403).json({ success: false, error: 'Bạn không có quyền xem hồ sơ sơ tuyển của đơn vị này.' });
        return;
      }
      unitId = sessionUnitId;
    }

    ensureAllSubmittedApplicationsHaveStaffRecords();
    const list = (
      unitId
        ? portalState.individualStaffRecords.filter((r) => r.schoolReviewUnitId === unitId)
        : portalState.individualStaffRecords
    )
      .filter(
        (r) =>
          isTestRuntime() ||
          (!isLegacyMockOrTestAppId(r?.applicationId) && !isNonUdnInstitutionRecord(r))
      )
      .filter(r => canReadStaffResult(req, r))
      .map((r) => {
        const schoolPreliminaryStatus =
          r.schoolPreliminaryStatus === 'school_not_submitted'
            ? 'pending_intake'
            : r.schoolPreliminaryStatus || 'pending_intake';
        if (summary) {
          const {
            studentApplication: _studentApplication,
            criteria: _criteria,
            otherAchievements: _otherAchievements,
            applicantProfileSnapshot: _applicantProfileSnapshot,
            ...row
          } = r;
          return schoolRecordForDisplay({ ...row, schoolPreliminaryStatus },
            (portalState.studentApplications[r.applicationId] || r.studentApplication)?.supplementRequests);
        }
        return schoolRecordForDisplay({
          ...r,
          schoolPreliminaryStatus,
          studentApplication: submittedApplication(portalState.studentApplications[r.applicationId]),
        });
      });
    res.status(200).json({ success: true, count: list.length, data: list });
  });

  router.post(
    '/school-review/applications/:id/criteria',
    requireAllowedRoles('SCHOOL_OFFICER', 'ADMIN'),
    (req: Request, res: Response): void => {
      const { id } = req.params;
      assertEditableReview(id, true);
      const { criterionId, status, note } = (req.body || {}) as {
        criterionId?: string;
        status?: string;
        note?: string;
      };
      const idx = portalState.individualStaffRecords.findIndex((r) => r.applicationId === id);
      if (idx === -1) {
        res.status(404).json({ success: false, error: `Không tìm thấy hồ sơ ${id}` });
        return;
      }

      const current = portalState.individualStaffRecords[idx];
      const actor = resolveSessionActor(req);
      const requests = schoolRequestsForDecision(res, current, actor, key => key === criterionId && status === 'reviewed');
      if (!requests) return;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const nextCriteria = (current.criteriaReview || []).map((c: Record<string, any>) =>
        c.criterionId === criterionId
          ? { ...c, status, noteSummary: note || c.noteSummary }
          : c
      );
      const updated = {
        ...current,
        studentApplication: submittedApplication(current.studentApplication),
        schoolPreliminaryStatus: requests.some(isWaitingForSchoolSupplement) ? 'supplement_requested'
          : requests.some(isReturnedSchoolSupplement) ? 'supplement_returned' : 'under_review',
        criteriaReview: nextCriteria,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        reviewedCriteriaCount: nextCriteria.filter((c: Record<string, any>) => c.status === 'reviewed').length,
      };
      portalState.individualStaffRecords[idx] = updated;
      savePortalStateToDisk();

      appendPortalAuditLog({
        track: 'INDIVIDUAL',
        applicationId: id,
        action: 'SCHOOL_CRITERION_JUDGMENT',
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        details: `Xét sơ tuyển tiêu chí ${criterionId}: ${status}`,
      });

      res.status(200).json({ success: true, data: updated });
    }
  );

  router.get('/individual/applications/:id/review-workspace', (req: Request, res: Response): void => {
    if (req.query.view === 'city-queue' && !authorizeCityQueueRequest(req, res)) return;
    const { id } = req.params;
    const record = portalState.individualStaffRecords.find((r) => r.applicationId === id);
    const studentApplication = submittedApplication(portalState.studentApplications[id] || record?.studentApplication);
    if (!record && !studentApplication) {
      res.status(404).json({ success: false, error: `Không tìm thấy hồ sơ ${id}` });
      return;
    }
    if (record && !canReadStaffResult(req, record)) {
      res.status(403).json({ success: false, error: 'Kết quả chưa công bố.' });
      return;
    }
    const view = record && schoolRecordForDisplay({ ...record, studentApplication });
    res.status(200).json({
      success: true,
      data: {
        applicationId: id,
        workspace: view?.workspaceState || null,
        workspaceState: view?.workspaceState || null,
        studentApplication: view?.studentApplication || studentApplication || null,
        record: view || null,
      },
    });
  });

  router.put(
    '/individual/applications/:id/review-workspace',
    requireAllowedRoles('SCHOOL_OFFICER', 'CITY_OFFICER', 'CITY_MANAGER', 'ADMIN'),
    (req: Request, res: Response): void => {
      const { id } = req.params;
      assertNoPortalSubmission('INDIVIDUAL', id);
      const {
        workspaceState: rawWorkspaceState,
        workspace,
        workflowStatus,
        schoolPreliminaryStatus,
        assignmentStatus,
        latestOperationalNote,
        studentSupplementCreated,
        studentApplication,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } = (req.body || {}) as Record<string, any>;
      const incomingWorkspace = rawWorkspaceState || workspace;

      const idx = portalState.individualStaffRecords.findIndex((r) => r.applicationId === id);
      if (idx === -1) {
        res.status(404).json({ success: false, error: `Không tìm thấy hồ sơ ${id}` });
        return;
      }

      const current = portalState.individualStaffRecords[idx];
      const actor = resolveSessionActor(req);
      const forwarded =
        current.schoolReviewSummary?.isForwardedToCity === true &&
        Boolean(current.schoolReviewSummary.forwardedAt);
      const isSchoolReview = current.currentReviewStage === 'SCHOOL' && !forwarded;
      const isCityReview = current.currentReviewStage === 'CITY' && forwarded;
      const expectedStage = isSchoolReview ? 'SCHOOL' : 'CITY';
      const canSync = isSchoolReview
        ? actor.role === 'SCHOOL_OFFICER' || actor.role === 'ADMIN'
        : isCityReview && ['CITY_OFFICER', 'CITY_MANAGER', 'ADMIN'].includes(actor.role);

      if (current.finalResultSummary?.outcome || !canSync || (incomingWorkspace?.reviewStage && incomingWorkspace.reviewStage !== expectedStage)) {
        res.status(409).json({
          success: false,
          errorCode: 'REVIEW_STAGE_MISMATCH',
          error: 'Hồ sơ không ở đúng cấp xét duyệt để lưu phiên làm việc. Vui lòng tải lại hồ sơ.',
        });
        return;
      }

      if (isSchoolReview && actor.role === 'SCHOOL_OFFICER' &&
          (!actor.unitId || actor.unitId !== current.schoolReviewUnitId)) {
        res.status(403).json({ success: false, error: 'Hồ sơ không thuộc đơn vị xét sơ tuyển của bạn.' });
        return;
      }
      const savedStudentApplication = portalState.studentApplications[id];
      const schoolRequests = isSchoolReview
        ? acknowledgeSchoolReturns(mergeSavedSchoolSupplementRequests(
            incomingWorkspace?.supplementRequests,
            (savedStudentApplication || current.studentApplication)?.supplementRequests,
            current.workspaceState?.supplementRequests
          ), incomingWorkspace)
        : undefined;
      if (schoolRequests) {
        const completing = Boolean(incomingWorkspace?.completedAt) ||
          (workflowStatus === 'review_completed' && current.workflowStatus !== 'review_completed') ||
          ['preliminary_completed', 'recommended_forwarding', 'not_recommended'].includes(schoolPreliminaryStatus);
        // Saving a different criterion can carry an older grade on the pending one.
        const decision: SchoolDecision = completing ? 'complete' : key => {
          const grade = incomingWorkspace?.criterionConclusions?.[key];
          const previous = current.workspaceState;
          return (grade && !isDeepStrictEqual(grade, previous?.criterionConclusions?.[key])) ||
            (incomingWorkspace?.criterionCompletedMap?.[key] === true && !previous?.criterionCompletedMap?.[key]);
        };
        if (rejectPendingSchoolReview(res, current, schoolRequestsForDisplay(schoolRequests), decision)) return;
      }
      if (isSchoolReview && studentSupplementCreated &&
          !schoolRequests?.some((request) => request.id === studentSupplementCreated.id)) {
        res.status(409).json({
          success: false,
          errorCode: 'SCHOOL_SUPPLEMENT_NOT_PERSISTED',
          error: 'Yêu cầu bổ sung chưa được lưu. Vui lòng tải lại hồ sơ.',
        });
        return;
      }
      const workspaceState = isSchoolReview && incomingWorkspace
        ? { ...incomingWorkspace, supplementRequests: schoolRequests }
        : incomingWorkspace;

      if (schoolRequests && (savedStudentApplication || studentApplication)) {
        portalState.studentApplications[id] = mergeSchoolReviewStudentApplication(
          savedStudentApplication,
          studentApplication || {},
          schoolRequests
        );
      } else if (studentApplication && typeof studentApplication === 'object') {
        const existingStuApp = savedStudentApplication || {};
        const preservedOtherAchievements =
          Array.isArray(studentApplication.otherAchievements) &&
          studentApplication.otherAchievements.length > 0
            ? studentApplication.otherAchievements
            : Array.isArray(existingStuApp.otherAchievements)
            ? existingStuApp.otherAchievements
            : [];
        const existingCritDeclsCount = Array.isArray(existingStuApp.criteria)
          ? existingStuApp.criteria.reduce(
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              (sum: number, c: Record<string, any>) => sum + collectCriterionDeclarations(c).length,
              0
            )
          : 0;
        const incomingCritDeclsCount = Array.isArray(studentApplication.criteria)
          ? studentApplication.criteria.reduce(
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              (sum: number, c: Record<string, any>) => sum + collectCriterionDeclarations(c).length,
              0
            )
          : 0;
        const preservedCriteria =
          incomingCritDeclsCount === 0 && existingCritDeclsCount > 0
            ? existingStuApp.criteria
            : studentApplication.criteria || existingStuApp.criteria;
        portalState.studentApplications[id] = {
          ...existingStuApp,
          ...submittedApplication(studentApplication),
          reviewStage: existingStuApp.reviewStage || expectedStage,
          status: existingStuApp.status || 'under_review',
          schoolPreliminaryStatus: current.schoolPreliminaryStatus,
          criteria: preservedCriteria,
          otherAchievements: preservedOtherAchievements,
          applicationId: id,
        };
      }

      const completedMap = workspaceState?.criterionCompletedMap || {};
      const conclusionsMap = workspaceState?.criterionConclusions || {};
      const requests = schoolRequests ? schoolRequestsForDisplay(schoolRequests) : (
        Array.isArray(workspaceState?.supplementRequests) ? workspaceState.supplementRequests : []
      );
      const activeWaitingSupps = requests.filter(
        (r: ReviewRow) =>
          isSchoolReview ? isWaitingForSchoolSupplement(r) : r.staffStatus === 'waiting_student' && r.status === 'active'
      );
      const activeReturnedSupps = requests.filter(
        (r: ReviewRow) =>
          isSchoolReview ? isReturnedSchoolSupplement(r) : r.staffStatus === 'student_returned' && r.status === 'active'
      );
      const waitingSupp = activeWaitingSupps[0];
      const returnedSupp = activeReturnedSupps[0];
      const completedCount = Object.values(completedMap).filter(Boolean).length;

      const stuAppForCounts = portalState.studentApplications[id];
      const nextCriteriaReview = (
        current.criteriaReview || createDefaultCriteriaReviewList()
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ).map((cr: Record<string, any>) => {
        const cid = cr.criterionId;
        const matchingCrit = (stuAppForCounts?.criteria || []).find(
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (c: Record<string, any>) => c.id === cid
        );
        const allDecls = matchingCrit ? collectCriterionDeclarations(matchingCrit) : null;
        const declaredCount =
          allDecls !== null ? allDecls.length : cr.declaredCount ?? 0;
        const evidenceCount =
          allDecls !== null
            ? allDecls.reduce(
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                (sum: number, d: Record<string, any>) => sum + (d.evidenceFiles?.length || 0),
                0
              )
            : cr.evidenceCount ?? 0;

        const hasWaitingSupp = activeWaitingSupps.some(
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (s: Record<string, any>) => s.criterionId === cid
        );
        const hasReturnedSupp = activeReturnedSupps.some(
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (s: Record<string, any>) => s.criterionId === cid
        );
        const conc = conclusionsMap[cid];
        const isDone = Boolean(completedMap[cid]) || Boolean(conc);
        if (hasWaitingSupp) {
          return {
            ...cr,
            declaredCount,
            evidenceCount,
            status: 'needs_supplement',
            noteSummary: waitingSupp?.message || cr.noteSummary,
          };
        }
        if (hasReturnedSupp) {
          return {
            ...cr,
            declaredCount,
            evidenceCount,
            status: 'supplement_returned',
            noteSummary:
              returnedSupp?.studentExplanation ||
              returnedSupp?.message ||
              cr.noteSummary,
          };
        }
        if (isDone) {
          return {
            ...cr,
            declaredCount,
            evidenceCount,
            status: conc?.conclusion === 'fail' ? 'needs_discussion' : 'reviewed',
            noteSummary:
              conc?.conclusion === 'fail'
                ? `Không đạt${conc.reason ? `: ${conc.reason}` : ''}`
                : conc?.reason || cr.noteSummary || 'Đạt yêu cầu tiêu chí',
          };
        }
        return {
          ...cr,
          declaredCount,
          evidenceCount,
          status: 'not_reviewed',
          noteSummary: undefined,
        };
      });

      const requestedSchoolStatus = [
        'forwarded_to_city', 'school_forwarded', 'supplement_requested', 'supplement_returned',
        'school_supplement_requested', 'school_supplement_resubmitted',
      ].includes(String(schoolPreliminaryStatus).toLowerCase()) ? undefined : schoolPreliminaryStatus;
      const resolvedSchoolStatus = isSchoolReview
        ? waitingSupp
          ? 'supplement_requested'
          : returnedSupp
          ? 'supplement_returned'
          : requestedSchoolStatus ||
          (workflowStatus === 'review_completed'
            ? 'preliminary_completed'
            : workflowStatus === 'under_review' &&
              (!current.schoolPreliminaryStatus ||
                current.schoolPreliminaryStatus === 'pending_intake' ||
                current.schoolPreliminaryStatus === 'supplement_requested' ||
                current.schoolPreliminaryStatus === 'supplement_returned')
            ? 'under_review'
            : current.schoolPreliminaryStatus)
        : current.schoolPreliminaryStatus;

      const isReopenedSchoolReview = isSchoolReview && resolvedSchoolStatus === 'under_review';

      const otherAchievementsList = Array.isArray(stuAppForCounts?.otherAchievements)
        ? stuAppForCounts.otherAchievements
        : [];
      const otherAchievementsEvidenceCount = otherAchievementsList.reduce(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (sum: number, d: Record<string, any>) => sum + (d.evidenceFiles?.length || 0),
        0
      );
      const recalculatedTotalDeclarations =
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        nextCriteriaReview.reduce((sum: number, cr: Record<string, any>) => sum + (cr.declaredCount || 0), 0) +
        otherAchievementsList.length;
      const recalculatedTotalEvidence =
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        nextCriteriaReview.reduce((sum: number, cr: Record<string, any>) => sum + (cr.evidenceCount || 0), 0) +
        otherAchievementsEvidenceCount;

      const isCityReviewCompleted =
        isCityReview &&
        ((workflowStatus || current.workflowStatus) === 'review_completed' ||
          completedCount === 5);
      const flaggedCrit = nextCriteriaReview.find(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (cr: Record<string, any>) =>
          cr.status === 'needs_discussion' ||
          (typeof cr.noteSummary === 'string' && cr.noteSummary.startsWith('Không đạt'))
      );

      const nextReview = {
        ...current,
        workspaceState: workspaceState || current.workspaceState,
        workflowStatus:
          isCityReviewCompleted && flaggedCrit
            ? 'needs_committee_review'
            : workflowStatus || current.workflowStatus,
        schoolPreliminaryStatus: resolvedSchoolStatus,
        schoolRecommendation: isReopenedSchoolReview
          ? 'pending'
          : current.schoolRecommendation,
        assignment: current.assignment
          ? {
              ...current.assignment,
              status: assignmentStatus || current.assignment.status,
            }
          : current.assignment,
        latestOperationalNote: latestOperationalNote || current.latestOperationalNote,
        reviewedCriteriaCount: completedCount,
        criteriaReview: nextCriteriaReview,
        totalDeclarations: recalculatedTotalDeclarations || current.totalDeclarations,
        totalEvidence: recalculatedTotalEvidence || current.totalEvidence,
        committeeSummary: isCityReviewCompleted
          ? {
              queueCategory: flaggedCrit ? 'needs_committee_review' : 'waiting_decision',
              flaggedCriterionName: flaggedCrit?.criterionName,
              officerSummaryNote:
                latestOperationalNote ||
                flaggedCrit?.noteSummary ||
                'Đã hoàn tất thẩm định 05 tiêu chí · Trình Hội đồng xét chọn.',
              submittedToCommitteeAt:
                current.committeeSummary?.submittedToCommitteeAt ||
                new Date().toLocaleDateString('vi-VN'),
            }
          : current.committeeSummary,
        schoolReviewSummary:
          isSchoolReview
            ? {
                ...(current.schoolReviewSummary || {
                  schoolReviewUnitId: current.schoolReviewUnitId || 'unit-dut',
                  schoolReviewUnitName: current.schoolReviewUnitName || 'Trường Đại học Bách khoa – ĐHĐN',
                  isForwardedToCity: false,
                  totalCriteriaCount: 5,
                }),
                status: resolvedSchoolStatus,
                recommendation: isReopenedSchoolReview
                  ? 'pending'
                  : current.schoolReviewSummary?.recommendation,
                reviewedCriteriaCount: completedCount,
                recommendingOfficerName:
                  current.schoolReviewSummary?.recommendingOfficerName || actor.name,
              }
            : current.schoolReviewSummary,
        supplementSummary: waitingSupp
          ? {
              requestCount: requests.length || 1,
              activeStatus: 'waiting_student',
              latestRequest: {
                ...waitingSupp,
                staffStatus: 'waiting_student',
              },
            }
          : returnedSupp
          ? {
              requestCount: requests.length || 1,
              activeStatus: 'student_returned',
              returnedDaysAgo: 0,
              latestRequest: {
                ...returnedSupp,
                staffStatus: 'student_returned',
              },
            }
          : {
              ...(current.supplementSummary || { requestCount: 0 }),
              ...(isSchoolReview && { latestRequest: undefined, returnedDaysAgo: undefined, requestCount: requests.length }),
              activeStatus: null,
            },
        updatedAt: 'Vừa cập nhật',
        updatedSortKey: Date.now(),
      };

      if (!isSchoolReview && studentSupplementCreated && portalState.studentApplications[id]) {
        const stuApp = portalState.studentApplications[id];
        const existingSupps = Array.isArray(stuApp.supplementRequests)
          ? stuApp.supplementRequests
          : [];
        if (
          !existingSupps.some(
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            (s: Record<string, any>) => s.id === studentSupplementCreated.id
          )
        ) {
          stuApp.supplementRequests = [
            {
              ...studentSupplementCreated,
              requestedAt: new Date().toLocaleDateString('vi-VN'),
              status: 'active',
            },
            ...existingSupps,
          ];
        }
        stuApp.status = 'supplement_required';
        stuApp.schoolPreliminaryStatus = resolvedSchoolStatus;
      } else if (portalState.studentApplications[id]) {
        const stuApp = portalState.studentApplications[id];
        if (resolvedSchoolStatus) {
          stuApp.schoolPreliminaryStatus = resolvedSchoolStatus;
        }
        if (waitingSupp) {
          stuApp.status = 'supplement_required';
        } else if (returnedSupp) {
          stuApp.status = 'supplement_sent';
        } else {
          if (!isSchoolReview && Array.isArray(stuApp.supplementRequests)) {
            stuApp.supplementRequests = stuApp.supplementRequests.map(
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              (s: Record<string, any>) =>
                s.status === 'active' || s.status === 'responded'
                  ? { ...s, status: 'completed' }
                  : s
            );
          }
          if (isCityReviewCompleted) {
            stuApp.status = 'all_reviewed';
            stuApp.reviewStage = 'COMMITTEE';
          } else if (
            stuApp.status === 'supplement_required' ||
            stuApp.status === 'supplement_sent'
          ) {
            stuApp.status = 'under_review';
          }
        }
      }
      const updated = {
        ...nextReview,
        studentApplication: submittedApplication(portalState.studentApplications[id] || current.studentApplication),
      };
      portalState.individualStaffRecords[idx] = updated;
      savePortalStateToDisk();

      appendPortalAuditLog({
        track: 'INDIVIDUAL',
        applicationId: id,
        action: 'SYNC_REVIEW_WORKSPACE',
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        details:
          latestOperationalNote ||
          `Cập nhật tiến độ xét duyệt hồ sơ (${completedCount}/5 tiêu chí)`,
      });

      res.status(200).json({ success: true, data: schoolRecordForDisplay(updated) });
    }
  );

  router.post(
    '/school-review/applications/:id/complete',
    requireAllowedRoles('SCHOOL_OFFICER', 'ADMIN'),
    (req: Request, res: Response): void => {
      const { id } = req.params;
      assertEditableReview(id, true);
      const { recommendation, summaryNote } = (req.body || {}) as {
        recommendation?: string;
        summaryNote?: string;
      };
      const idx = portalState.individualStaffRecords.findIndex((r) => r.applicationId === id);
      if (idx === -1) {
        res.status(404).json({ success: false, error: `Không tìm thấy hồ sơ ${id}` });
        return;
      }

      const actor = resolveSessionActor(req);
      const current = portalState.individualStaffRecords[idx];
      if (!schoolRequestsForDecision(res, current, actor, 'complete')) return;
      const nextRec =
        recommendation === 'not_recommended'
          ? 'not_recommended'
          : recommendation === 'recommended'
          ? 'recommended'
          : recommendation === 'pending'
          ? 'pending'
          : undefined;
      const nextStatus =
        nextRec === 'recommended'
          ? 'recommended_forwarding'
          : nextRec === 'not_recommended'
          ? 'not_recommended'
          : 'preliminary_completed';

      if (portalState.studentApplications[id]) {
        portalState.studentApplications[id].schoolPreliminaryStatus = nextStatus;
        portalState.studentApplications[id].schoolRecommendation =
          nextRec || portalState.studentApplications[id].schoolRecommendation;
        if (nextRec === 'not_recommended') {
          portalState.studentApplications[id].status = 'not_recognized';
          portalState.studentApplications[id].reviewStage = 'COMPLETED';
          portalState.studentApplications[id].councilFeedback = summaryNote;
        } else if (nextRec === 'pending' || nextRec === 'recommended') {
          portalState.studentApplications[id].status = 'under_review';
          portalState.studentApplications[id].reviewStage = 'SCHOOL';
        }
      }

      const updated = {
        ...current,
        schoolPreliminaryStatus: nextStatus,
        schoolRecommendation: nextRec || current.schoolRecommendation,
        schoolRecommendationNotes:
          nextRec === 'recommended'
            ? summaryNote || current.schoolRecommendationNotes
            : nextRec === 'pending'
            ? undefined
            : current.schoolRecommendationNotes,
        schoolRecommendationReason:
          nextRec === 'not_recommended'
            ? summaryNote || current.schoolRecommendationReason
            : nextRec === 'pending'
            ? undefined
            : current.schoolRecommendationReason,
        reviewedCriteriaCount: 5,
        latestOperationalNote:
          nextRec === 'pending'
            ? `Đã hoàn tác kết luận đề xuất (${actor.name})`
            : summaryNote || current.latestOperationalNote,
        schoolReviewSummary: {
          ...(current.schoolReviewSummary || {}),
          schoolReviewUnitId: current.schoolReviewUnitId || 'unit-dut',
          schoolReviewUnitName: current.schoolReviewUnitName || 'Trường Đại học Bách khoa – ĐHĐN',
          recommendingOfficerName: actor.name,
          status: nextStatus,
          reviewedCriteriaCount: 5,
          totalCriteriaCount: 5,
          recommendation: nextRec || current.schoolReviewSummary?.recommendation,
          officerNotes:
            nextRec === 'pending'
              ? undefined
              : summaryNote || current.latestOperationalNote,
          notRecommendedReason:
            nextRec === 'not_recommended'
              ? summaryNote || current.schoolReviewSummary?.notRecommendedReason
              : nextRec === 'pending'
              ? undefined
              : current.schoolReviewSummary?.notRecommendedReason,
        },
        studentApplication: submittedApplication(portalState.studentApplications[id] || current.studentApplication),
      };
      portalState.individualStaffRecords[idx] = updated;
      savePortalStateToDisk();

      appendPortalAuditLog({
        track: 'INDIVIDUAL',
        applicationId: id,
        action: 'COMPLETE_SCHOOL_PRELIMINARY_REVIEW',
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        details: `Kết luận xét sơ tuyển: ${recommendation || 'preliminary_completed'}`,
      });

      res.status(200).json({ success: true, data: updated });
    }
  );

  router.post(
    '/school-review/applications/:id/forward',
    requireAllowedRoles('SCHOOL_OFFICER', 'ADMIN'),
    (req: Request, res: Response): void => {
      const { id } = req.params;
      assertEditableReview(id, true);
      const idx = portalState.individualStaffRecords.findIndex((r) => r.applicationId === id);
      if (idx === -1) {
        res.status(404).json({ success: false, error: `Không tìm thấy hồ sơ ${id}` });
        return;
      }

      const actor = resolveSessionActor(req);
      const current = portalState.individualStaffRecords[idx];
      if (!schoolRequestsForDecision(res, current, actor, 'complete')) return;
      const now = new Date().toISOString();

      if (portalState.studentApplications[id]) {
        portalState.studentApplications[id].reviewStage = 'CITY';
        portalState.studentApplications[id].schoolPreliminaryStatus = 'forwarded_to_city';
        portalState.studentApplications[id].schoolRecommendation = 'recommended';
        portalState.studentApplications[id].status = 'under_review';
      }

      const nextWorkspaceState = current.workspaceState
        ? {
            ...current.workspaceState,
            reviewStage: 'CITY',
            hasStartedReview: false,
            completedAt: undefined,
            criterionCompletedMap: {},
            criterionConclusions: {},
            scopeRecords: {},
          }
        : undefined;
      const updated = {
        ...current,
        workspaceState: nextWorkspaceState,
        currentReviewStage: 'CITY',
        schoolPreliminaryStatus: 'forwarded_to_city',
        workflowStatus: 'unassigned',
        assignment: null,
        reviewedCriteriaCount: 0,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        criteriaReview: (current.criteriaReview || []).map((c: Record<string, any>) => ({
          ...c,
          status: 'not_reviewed',
          noteSummary: undefined,
        })),
        schoolReviewSummary: {
          ...(current.schoolReviewSummary || {}),
          schoolReviewUnitId: current.schoolReviewUnitId || 'unit-dut',
          schoolReviewUnitName: current.schoolReviewUnitName || 'Trường Đại học Bách khoa – ĐHĐN',
          recommendingOfficerName: actor.name,
          forwardedByName: actor.name,
          forwardedAt: now,
          isForwardedToCity: true,
          status: 'forwarded_to_city',
          recommendation: 'recommended',
        },
        latestOperationalNote: `Đã chuyển từ ${current.schoolReviewUnitName || 'Đơn vị xét sơ tuyển'} lên Hội Sinh viên Đại học Đà Nẵng (${now}).`,
        studentApplication: submittedApplication(portalState.studentApplications[id] || current.studentApplication),
      };
      portalState.individualStaffRecords[idx] = updated;
      savePortalStateToDisk();

      appendPortalAuditLog({
        track: 'INDIVIDUAL',
        applicationId: id,
        action: 'FORWARD_SCHOOL_APPLICATION_TO_CITY',
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        details: 'Chuyển hồ sơ cá nhân lên cấp Đại học Đà Nẵng.',
      });

      res.status(200).json({
        success: true,
        message: 'Đã xác nhận và chuyển hồ sơ lên Hội Sinh viên Đại học Đà Nẵng.',
        data: updated,
      });
    }
  );

  router.post(
    '/individual/applications/:id/assign',
    requireAllowedRoles('CITY_MANAGER', 'ADMIN'),
    (req: Request, res: Response): void => {
      const { id } = req.params;
      assertEditableReview(id, false);
      const { officerId, reason } = (req.body || {}) as {
        officerId?: string;
        reason?: string;
      };
      const idx = portalState.individualStaffRecords.findIndex((r) => r.applicationId === id);
      if (idx === -1) {
        res.status(404).json({ success: false, error: `Không tìm thấy hồ sơ ${id}` });
        return;
      }

      const officerAcc =
        STAFF_SEED_ACCOUNTS.find((s) => s.id === officerId) ||
        STAFF_SEED_ACCOUNTS.find((s) => s.role === 'CITY_OFFICER');
      const actor = resolveSessionActor(req);
      const current = portalState.individualStaffRecords[idx];
      const updated = {
        ...current,
        workflowStatus: 'assigned',
        assignment: {
          officerId: officerAcc?.id || 'staff-off-nam',
          officerName: officerAcc?.fullName || 'Cán bộ xét duyệt cấp Đại học Đà Nẵng',
          assignedAt: new Date().toISOString(),
          assignedBy: actor.name,
          reason,
        },
        studentApplication: submittedApplication(portalState.studentApplications[id] || current.studentApplication),
      };
      portalState.individualStaffRecords[idx] = updated;
      savePortalStateToDisk();

      appendPortalAuditLog({
        track: 'INDIVIDUAL',
        applicationId: id,
        action: 'ASSIGN_INDIVIDUAL_OFFICER',
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        details: `Phân công cán bộ ${updated.assignment.officerName} thẩm định hồ sơ cá nhân.`,
      });

      res.status(200).json({ success: true, data: updated });
    }
  );

  router.post(
    '/individual/applications/:id/committee-decision',
    ...committeeOnly,
    (req: Request, res: Response): void => {
      const { id } = req.params;
      assertNoPortalSubmission('INDIVIDUAL', id);
      const parsed = z.object({ outcome: outcomeSchema, internalNote: z.string().optional() }).safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ success: false, error: 'Kết luận không hợp lệ.' });
        return;
      }
      const { outcome, internalNote } = parsed.data;
      const idx = portalState.individualStaffRecords.findIndex((r) => r.applicationId === id);
      if (idx === -1) {
        res.status(404).json({ success: false, error: `Không tìm thấy hồ sơ ${id}` });
        return;
      }

      const actor = req.actor!;
      const current = portalState.individualStaffRecords[idx];
      if (current.finalResultSummary?.isPublished) {
        res.status(409).json({ success: false, error: 'Kết quả đã công bố.' });
        return;
      }
      const student = portalState.studentApplications[id];
      if (student) {
        portalState.studentApplications[id] = {
          ...student,
          status: 'all_reviewed',
          reviewStage: 'COMMITTEE',
          councilFeedback: undefined,
        };
      }

      const updated = {
        ...current,
        workflowStatus: 'ready_for_finalization',
        committeeSummary: current.committeeSummary
          ? {
              ...current.committeeSummary,
              queueCategory: 'ready_for_finalization',
            }
          : {
              queueCategory: 'ready_for_finalization',
              officerSummaryNote: 'Đã ghi nhận kết luận xét chọn của Hội đồng.',
              submittedToCommitteeAt: new Date().toLocaleDateString('vi-VN'),
            },
        finalResultSummary: {
          isPublished: false,
          outcome,
          internalNote: internalNote || '',
          decidedAt: new Date().toISOString(),
          decidedBy: actor.fullName,
        },
        studentApplication: submittedApplication(portalState.studentApplications[id] || current.studentApplication),
      };
      portalState.individualStaffRecords[idx] = updated;
      savePortalStateToDisk();

      appendPortalAuditLog({
        track: 'INDIVIDUAL',
        applicationId: id,
        action: 'RECORD_INDIVIDUAL_COMMITTEE_DECISION',
        actorId: actor.userId,
        actorName: actor.fullName,
        actorRole: actor.activeRole,
        details: `Hội đồng ghi nhận kết quả cá nhân: ${outcome}`,
      });

      res.status(200).json({ success: true, data: updated });
    }
  );

  router.post(
    '/individual/results/publish',
    ...committeeOnly,
    (req: Request, res: Response): void => {
      const parsed = publicationSchema.safeParse(req.body);
      if (!parsed.success || new Set(parsed.data.decisions.map(d => d.applicationId)).size !== parsed.data.decisions.length) {
        res.status(400).json({ success: false, error: 'Vui lòng kiểm tra danh sách công bố.' });
        return;
      }

      // Validate the entire cohort before publishing. Later arrivals wait for the next batch.
      const { decisionNumber, decisions } = parsed.data;
      const records = new Map(portalState.individualStaffRecords.map(r => [r.applicationId, r]));
      for (const { applicationId, outcome } of decisions) {
        assertNoPortalSubmission('INDIVIDUAL', applicationId);
        const result = records.get(applicationId)?.finalResultSummary;
        if (!result || result.isPublished || result.outcome !== outcome || !portalState.studentApplications[applicationId]) {
          res.status(409).json({ success: false, error: 'Danh sách đã thay đổi. Vui lòng tải lại và kiểm tra kết quả.' });
          return;
        }
      }

      const selected = new Set(decisions.map(d => d.applicationId));
      const now = new Date();
      const students = { ...portalState.studentApplications };
      portalState.individualStaffRecords = portalState.individualStaffRecords.map(rec => {
        const id = rec.applicationId;
        if (!selected.has(id)) return rec;
        const outcome = rec.finalResultSummary.outcome;
        students[id] = {
          ...students[id],
          status: outcome,
          reviewStage: 'COMPLETED',
          decisionCode: decisionNumber,
          awardedAt: now.toLocaleDateString('vi-VN'),
          councilFeedback: undefined,
        };
        return {
          ...rec,
          studentApplication: submittedApplication(students[id]),
          workflowStatus: outcome === 'recognized' ? 'finalized_recognized' : 'finalized_not_recognized',
          finalResultSummary: {
            ...rec.finalResultSummary,
            isPublished: true,
            decisionNumber,
            publishedAt: now.toISOString(),
          },
        };
      });
      portalState.studentApplications = students;
      savePortalStateToDisk();

      const actor = req.actor!;
      appendPortalAuditLog({
        track: 'INDIVIDUAL',
        action: 'PUBLISH_INDIVIDUAL_RESULTS',
        actorId: actor.userId,
        actorName: actor.fullName,
        actorRole: actor.activeRole,
        details: `Công bố quyết định Sinh viên 5 Tốt cấp Đại học Đà Nẵng (${decisionNumber})`,
      });

      res.status(200).json({
        success: true,
        publishedCount: selected.size,
        decisionNumber,
      });
    }
  );
}
