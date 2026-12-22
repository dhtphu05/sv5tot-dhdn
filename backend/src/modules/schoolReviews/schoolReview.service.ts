/**
 * 5TOT ĐHĐN — School Review Domain Service (Backend V2)
 *
 * Implements business logic for School Preliminary review:
 * - Scoped queue retrieval with UDN / independent institution boundaries.
 * - Preliminary criterion judgment recording with revision numbering.
 * - Supplement request issuance and student response handling.
 * - Recommendation recording (5/5 criteria checked, 0 open supplements).
 * - Forwarding to City (Single and Batch) transitioning state to CITY_UNASSIGNED.
 */

import type { ISchoolReviewRepository } from './schoolReview.repository';
import type { IIndividualApplicationRepository } from '../individualApplications/individualApplication.repository';
import type { AuthenticatedActor } from '../authorization/authorization.types';
import type {
  SchoolApplicationQueueItemDto,
  SchoolQueueFilter,
  SchoolQueueMetricsDto,
  SchoolApplicationDetailDto,
  SchoolCriterionJudgmentDto,
  SupplementRequestDto,
  SupplementResponseDto,
  ReviewJudgmentStatus,
  SupplementScopeType,
  SupplementLifecycleStatus,
  SchoolRecommendation,
} from './schoolReview.types';
import type {
  IndividualApplicationDto,
  IndividualCriterionCode,
} from '../individualApplications/individualApplication.types';
import { SchoolReviewPolicy, INDIVIDUAL_CRITERIA_CODES } from './schoolReview.policy';
import { ApiError } from '../../shared/errors/apiError';
import type { PaginatedResult } from '../../shared/query/pagination';
import type { IEmailService } from '../../shared/email/email.types';
import { logger } from '../../shared/logging/logger';
import { resolveCriterionName } from '../../shared/email/emailTemplates';
import { deadlineFields, matchesSchoolAlias, requestAliases } from '../domainPortal/domainPortal.supplementTarget';
import { submittedApplication, withSchoolSupplementLock } from '../domainPortal/domainPortal.schoolSupplementSync';
import { recallSchoolSupplement } from './schoolSupplementRecall';

export class SchoolReviewService {
  constructor(
    private readonly schoolReviewRepo: ISchoolReviewRepository,
    private readonly applicationRepo?: IIndividualApplicationRepository,
    private readonly emailService?: IEmailService
  ) {}

  public async getQueue(
    actor: AuthenticatedActor,
    filter: SchoolQueueFilter
  ): Promise<PaginatedResult<SchoolApplicationQueueItemDto>> {
    const effectiveUnitId = actor.schoolReviewUnitId || 'unit-udn';
    const effectiveFilter: SchoolQueueFilter = {
      ...filter,
      schoolReviewUnitId: effectiveUnitId,
    };
    return this.schoolReviewRepo.listSchoolApplications(effectiveFilter);
  }

  public async getMetrics(
    actor: AuthenticatedActor,
    seasonId?: string
  ): Promise<SchoolQueueMetricsDto> {
    const effectiveUnitId = actor.schoolReviewUnitId || 'unit-udn';
    return this.schoolReviewRepo.getSchoolQueueMetrics(effectiveUnitId, seasonId);
  }

  public async getApplicationDetail(
    actor: AuthenticatedActor,
    applicationId: string
  ): Promise<SchoolApplicationDetailDto> {
    const detail = await this.schoolReviewRepo.getApplicationWithReviewDetails(applicationId);
    if (!detail) {
      throw ApiError.notFound('Không tìm thấy hồ sơ xét chọn.', 'APPLICATION_NOT_FOUND');
    }

    SchoolReviewPolicy.assertOfficerReviewUnitScope(actor, detail as any);
    return detail;
  }

  public async saveCriterionJudgment(
    actor: AuthenticatedActor,
    applicationId: string,
    criterionCode: IndividualCriterionCode,
    judgmentStatus: ReviewJudgmentStatus,
    reviewerNote?: string
  ): Promise<SchoolCriterionJudgmentDto> {
    const detail = await this.schoolReviewRepo.getApplicationWithReviewDetails(applicationId);
    if (!detail) {
      throw ApiError.notFound('Không tìm thấy hồ sơ xét chọn.', 'APPLICATION_NOT_FOUND');
    }

    SchoolReviewPolicy.assertOfficerReviewUnitScope(actor, detail as any);
    SchoolReviewPolicy.assertCanMutatePreliminaryJudgment(detail as any);

    if (!INDIVIDUAL_CRITERIA_CODES.includes(criterionCode)) {
      throw ApiError.badRequest(`Mã tiêu chí không hợp lệ: ${criterionCode}`, 'INVALID_CRITERION_CODE');
    }

    const judgment = await this.schoolReviewRepo.saveCriterionJudgment({
      applicationId,
      criterionCode,
      judgmentStatus,
      reviewerUserId: actor.userId,
      reviewerNameSnapshot: actor.fullName,
      reviewerNote,
    });

    await this.schoolReviewRepo.recordAuditEvent({
      actorUserId: actor.userId,
      applicationId,
      seasonId: detail.seasonId,
      institutionId: detail.institutionId,
      schoolReviewUnitId: detail.schoolReviewUnitId,
      action: 'SAVE_SCHOOL_CRITERION_JUDGMENT',
      metadata: { criterionCode, judgmentStatus, reviewerNote },
    });

    return judgment;
  }

  public async requestSupplement(
    actor: AuthenticatedActor,
    applicationId: string,
    data: {
      criterionOrReqCode: string;
      scopeType: SupplementScopeType;
      targetDeclarationId?: string;
      targetEvidenceLinkId?: string;
      criterionName?: string;
      requirementTitle?: string;
      declarationTitle?: string;
      requestReason: string;
      requiredAction?: string;
      deadlineAt?: Date;
    }
  ): Promise<SupplementRequestDto> {
    return withSchoolSupplementLock(applicationId, () => this.createSchoolSupplement(actor, applicationId, data));
  }

  private async createSchoolSupplement(
    actor: AuthenticatedActor,
    applicationId: string,
    data: Parameters<SchoolReviewService['requestSupplement']>[2]
  ): Promise<SupplementRequestDto> {
    const detail = await this.schoolReviewRepo.getApplicationWithReviewDetails(applicationId);
    if (!detail) {
      throw ApiError.notFound('Không tìm thấy hồ sơ xét chọn.', 'APPLICATION_NOT_FOUND');
    }

    SchoolReviewPolicy.assertOfficerReviewUnitScope(actor, detail as any);
    const existingSupplements = await this.schoolReviewRepo.listSupplementRequests(applicationId, 'SCHOOL');
    SchoolReviewPolicy.assertCanRequestSupplement(detail as any, existingSupplements);

    const supplement = await this.schoolReviewRepo.createSupplementRequest({
      applicationId,
      criterionOrReqCode: data.criterionOrReqCode,
      scopeType: data.scopeType,
      targetDeclarationId: data.targetDeclarationId,
      targetEvidenceLinkId: data.targetEvidenceLinkId,
      requestReason: data.requestReason,
      requiredAction: data.requiredAction,
      deadlineAt: data.deadlineAt,
      requestedByUserId: actor.userId,
      requestedByNameSnapshot: actor.fullName,
      requestedByRole: actor.activeRole,
    });

    await this.schoolReviewRepo.recordAuditEvent({
      actorUserId: actor.userId,
      applicationId,
      seasonId: detail.seasonId,
      institutionId: detail.institutionId,
      schoolReviewUnitId: detail.schoolReviewUnitId,
      action: 'REQUEST_SCHOOL_SUPPLEMENT',
      metadata: {
        supplementRequestId: supplement.id,
        criterionOrReqCode: data.criterionOrReqCode,
        requestReason: data.requestReason,
      },
    });

    await this.schoolReviewRepo.recordOutboxEvent({
      eventType: 'SUPPLEMENT_REQUESTED',
      payload: {
        supplementRequestId: supplement.id,
        applicationId,
        recipientUserId: detail.applicantUserId,
        stage: 'SCHOOL',
        criterionOrReqCode: data.criterionOrReqCode,
        requestReason: data.requestReason,
      },
    });

    // 0. Synchronize directly into in-memory portalState for instantaneous Student Portal reflection
    try {
      const { portalState, savePortalStateToDisk } = await import('../domainPortal/domainPortal.state');
      const studentApp =
        portalState.studentApplications[applicationId] ||
        Object.values(portalState.studentApplications).find(
          (a: any) =>
            a?.id === applicationId ||
            a?.applicationId === applicationId ||
            a?.applicationCode === applicationId
        );
      const normCode = (data.criterionOrReqCode || '').toLowerCase();
      let cId = 'ethics';
      let cNum = 1;
      let cName = 'Đạo đức tốt';
      if (normCode.includes('academic') || normCode.startsWith('tc2') || normCode.includes('tc02')) {
        cId = 'academic'; cNum = 2; cName = 'Học tập tốt';
      } else if (normCode.includes('physical') || normCode.startsWith('tc3') || normCode.includes('tc03')) {
        cId = 'physical'; cNum = 3; cName = 'Thể lực tốt';
      } else if (normCode.includes('volunteer') || normCode.startsWith('tc4') || normCode.includes('tc04')) {
        cId = 'volunteer'; cNum = 4; cName = 'Tình nguyện tốt';
      } else if (normCode.includes('integration') || normCode.startsWith('tc5') || normCode.includes('tc05')) {
        cId = 'integration'; cNum = 5; cName = 'Hội nhập tốt';
      }

      const rawActions = (data as any).allowedActions || (data.requiredAction ? [data.requiredAction] : ['addEvidence', 'editDeclaration']);
      const normActions = Array.isArray(rawActions)
        ? Array.from(new Set(rawActions.flatMap((a: string) => {
            const lower = a.toLowerCase();
            const acts: string[] = [a];
            if (lower.includes('minh chứng') || lower === 'addevidence') acts.push('addEvidence', 'replaceEvidence', 'confirmEvidence');
            if (lower.includes('kê khai') || lower.includes('chỉnh sửa') || lower === 'editdeclaration') acts.push('editDeclaration');
            if (lower.includes('thêm') || lower === 'adddeclaration') acts.push('addDeclaration');
            return acts;
          })))
        : ['addEvidence', 'editDeclaration'];

      let cleanTargetDeclId = data.targetDeclarationId;
      if (cleanTargetDeclId && cleanTargetDeclId.includes('__')) {
        cleanTargetDeclId = cleanTargetDeclId.split('__').slice(1).join('__');
      }

      const mappedSup = {
        id: supplement.id,
        criterionId: cId,
        criterionName: data.criterionName || cName,
        criterionNumber: cNum,
        requirementId: data.criterionOrReqCode,
        requirementTitle: data.requirementTitle || cName,
        declarationId: cleanTargetDeclId,
        declarationTitle: data.declarationTitle,
        scopeLevel: cleanTargetDeclId ? 'declaration' : 'criterion',
        message: data.requestReason,
        requestedAt: supplement.requestedAt ? new Date(supplement.requestedAt).toLocaleDateString('vi-VN') : '',
        ...deadlineFields(supplement.deadlineAt ?? data.deadlineAt),
        originatingReviewStage: 'SCHOOL',
        allowedActions: normActions,
        status: 'active',
        staffStatus: 'waiting_student',
      };

      if (studentApp) {
        studentApp.status = 'supplement_required';
        studentApp.schoolPreliminaryStatus = 'SCHOOL_SUPPLEMENT_REQUESTED';
        if (!Array.isArray(studentApp.supplementRequests)) {
          studentApp.supplementRequests = [];
        }
        const existingIdx = studentApp.supplementRequests.findIndex(
          (r: any) => r.id === supplement.id
        );
        if (existingIdx >= 0) {
          studentApp.supplementRequests[existingIdx] = mappedSup;
        } else {
          studentApp.supplementRequests.push(mappedSup);
        }
      }

      const staffRec = portalState.individualStaffRecords.find(
        (r) =>
          r.applicationId === applicationId ||
          (r as any).id === applicationId ||
          (r as any).applicationCode === applicationId
      );
      if (staffRec) {
        staffRec.workflowStatus = 'supplement_requested';
        staffRec.schoolPreliminaryStatus = 'supplement_requested';
        if (!staffRec.workspaceState) {
          staffRec.workspaceState = {
            applicationId,
            reviewStage: 'SCHOOL',
            hasStartedReview: true,
            scopeRecords: {},
            evidenceRecords: {},
            criterionCompletedMap: {},
            criterionConclusions: {},
            supplementRequests: [],
            historyEvents: [],
          };
        }
        if (!Array.isArray(staffRec.workspaceState.supplementRequests)) {
          staffRec.workspaceState.supplementRequests = [];
        }
        const wsIdx = staffRec.workspaceState.supplementRequests.findIndex(
          (r: any) => r.id === supplement.id
        );
        if (wsIdx >= 0) {
          staffRec.workspaceState.supplementRequests[wsIdx] = mappedSup;
        } else {
          staffRec.workspaceState.supplementRequests.push(mappedSup);
        }
      }
      savePortalStateToDisk();
    } catch {
      // Ignore if portalState not available
    }

    // 1. Authoritative In-App Notification (Dịch vụ 1)
    if (typeof this.schoolReviewRepo.createNotification === 'function') {
      await this.schoolReviewRepo.createNotification({
        recipientUserId: detail.applicantUserId,
        category: 'SUPPLEMENT_REQUESTED',
        channel: 'IN_APP_AND_EMAIL',
        title: `[5TOT ĐHĐN] Yêu cầu bổ sung minh chứng hồ sơ ${detail.applicationCode}`,
        body: `Cán bộ thẩm định yêu cầu bổ sung minh chứng cho ${data.criterionName || resolveCriterionName(data.criterionOrReqCode)}${data.requirementTitle ? ' (' + data.requirementTitle + ')' : ''}. Lý do: ${data.requestReason}`,
        track: 'INDIVIDUAL',
        applicationId,
        actionUrl: `/?route=application_detail&id=${applicationId}`,
      }).catch((err) => {
        logger.warn('Failed to persist in-app notification for supplement request', {
          error: err instanceof Error ? err.message : String(err),
          applicationId,
        });
      });
    }

    // 2. Authoritative Email Notification via Resend (Dịch vụ 1)
    if (this.emailService && detail.email) {
      try {
        logger.info(`[SchoolReviewService] Dispatching supplement email to ${detail.email}`);
        await this.emailService.sendSupplementRequestEmail({
          to: detail.email,
          studentName: detail.applicantName || 'Sinh viên',
          applicationCode: detail.applicationCode,
          institutionName: detail.institutionName,
          criterionOrReqCode: data.criterionOrReqCode,
          criterionName: data.criterionName || resolveCriterionName(data.criterionOrReqCode),
          requirementTitle: data.requirementTitle,
          declarationTitle: data.declarationTitle,
          requestReason: data.requestReason,
          requiredAction: data.requiredAction,
          deadlineAt: data.deadlineAt,
          reviewerNameSnapshot: actor.fullName,
        });
      } catch (err: unknown) {
        logger.error('Failed to dispatch supplement request email via Resend', {
          error: err instanceof Error ? err.message : String(err),
          applicationId,
          studentEmail: detail.email,
        });
      }
    }

    return supplement;
  }

  public async listSupplements(
    actor: AuthenticatedActor,
    applicationId: string
  ): Promise<SupplementRequestDto[]> {
    const detail = await this.schoolReviewRepo.getApplicationWithReviewDetails(applicationId);
    if (!detail) {
      throw ApiError.notFound('Không tìm thấy hồ sơ xét chọn.', 'APPLICATION_NOT_FOUND');
    }

    const isOwner = detail.applicantUserId === actor.userId;
    if (!isOwner) {
      SchoolReviewPolicy.assertOfficerReviewUnitScope(actor, detail as any);
    }

    return this.schoolReviewRepo.listSupplementRequests(applicationId, 'SCHOOL');
  }

  public async resolveSupplement(
    actor: AuthenticatedActor,
    applicationId: string,
    supplementId: string,
    status: SupplementLifecycleStatus,
    note?: string
  ): Promise<SupplementRequestDto | Pick<SupplementRequestDto, 'id' | 'individualApplicationId' | 'stage' | 'status'>> {
    const detail = await this.getApplicationDetail(actor, applicationId);
    SchoolReviewPolicy.assertCanMutatePreliminaryJudgment(detail as any);
    return withSchoolSupplementLock(detail.applicationCode, async () => {
      // Concurrent resolutions must count siblings after the previous operation finishes.
      const current = await this.getApplicationDetail(actor, applicationId);
      SchoolReviewPolicy.assertCanMutatePreliminaryJudgment(current as any);
      if (status === 'CANCELLED') {
        return recallSchoolSupplement(this.schoolReviewRepo, actor, current, supplementId, note);
      }
      return this.resolveSchoolGrade(actor, current, applicationId, supplementId, status, note);
    });
  }

  private async resolveSchoolGrade(
    actor: AuthenticatedActor,
    detail: SchoolApplicationDetailDto,
    applicationId: string,
    supplementId: string,
    status: SupplementLifecycleStatus,
    note?: string
  ) {
    const { portalState, savePortalStateToDisk } = await import('../domainPortal/domainPortal.state');
    const portalKey = portalState.studentApplications[detail.applicationCode] ? detail.applicationCode : detail.id;
    const isSameApplication = (record: Record<string, unknown>) =>
      record.applicationId === detail.applicationCode || record.applicationId === detail.id;
    const studentApp = portalState.studentApplications[portalKey];
    const staffRecord = portalState.individualStaffRecords.find(isSameApplication);
    const findPortalCopy = (requests: unknown) =>
      Array.isArray(requests) ? requests.find((request) => request?.id === supplementId) : undefined;
    const studentRequest = findPortalCopy(studentApp?.supplementRequests);
    const workspaceRequest = findPortalCopy(staffRecord?.workspaceState?.supplementRequests);
    const notFound = () => ApiError.notFound('yêu cầu bổ sung hồ sơ', 'SUPPLEMENT_NOT_FOUND');

    const school = detail.supplementRequests.filter(r => r.stage === 'SCHOOL' && r.track === 'INDIVIDUAL' &&
      (r.individualApplicationId === detail.id || r.individualApplicationId === detail.applicationCode));
    const copies = [studentApp?.supplementRequests, staffRecord?.workspaceState?.supplementRequests]
      .flatMap(list => Array.isArray(list) ? list : []);
    const unique = [...new Map(copies.map(row => [row.id, row])).values()];
    const aliases = requestAliases(unique, school);
    for (const [id, canonical] of aliases) {
      const valid = copies.filter(r => r.id === id).every(r =>
        (!r.requestingReviewUnitId || r.requestingReviewUnitId === detail.schoolReviewUnitId) &&
        requestAliases([r], school).get(id) === canonical);
      if (!valid || school.some(r => r.id === id)) aliases.delete(id);
    }
    // Reject uncertain legacy matches within the former student submission window.
    if (!aliases.has(supplementId) && !school.some(r => r.id === supplementId) && copies.some(row => row.id === supplementId &&
      school.some(r => matchesSchoolAlias(row, r, 7500)))) {
      throw ApiError.conflict('Không xác định được yêu cầu bổ sung tương ứng. Vui lòng tải lại hồ sơ.', 'SUPPLEMENT_AMBIGUOUS');
    }
    const canonicalId = aliases.get(supplementId) || supplementId;
    let existing = await this.schoolReviewRepo.getSupplementRequestById(canonicalId);
    if (!existing && canonicalId !== supplementId) throw notFound();
    const legacy = !existing && Boolean(studentRequest || workspaceRequest);
    const legacyResult = { id: supplementId, individualApplicationId: detail.id, stage: 'SCHOOL' as const, status };
    if (legacy) {
      const hasSchoolOrigin = (request: Record<string, unknown>) =>
        (!request.originatingReviewStage || request.originatingReviewStage === 'SCHOOL') &&
        (!request.requestingReviewUnitId || request.requestingReviewUnitId === detail.schoolReviewUnitId);
      if (
        !studentRequest || !workspaceRequest ||
        detail.currentReviewStage !== 'SCHOOL_PRELIMINARY' ||
        staffRecord?.currentReviewStage !== 'SCHOOL' ||
        staffRecord.workspaceState?.reviewStage !== 'SCHOOL' ||
        (staffRecord.schoolReviewUnitId && staffRecord.schoolReviewUnitId !== detail.schoolReviewUnitId) ||
        (studentApp?.reviewStage && studentApp.reviewStage !== 'SCHOOL') ||
        !hasSchoolOrigin(studentRequest) || !hasSchoolOrigin(workspaceRequest)
      ) {
        throw notFound();
      }
      if (studentRequest.resolutionStatus === 'CANCELLED' || workspaceRequest.resolutionStatus === 'CANCELLED') {
        throw ApiError.conflict('Yêu cầu đã được thu hồi.', 'SUPPLEMENT_NOT_OPEN');
      }
      if (studentRequest.status === 'completed' && workspaceRequest.status === 'completed') {
        const resolvedStatus = workspaceRequest.resolutionStatus;
        return resolvedStatus === 'RESOLVED_SATISFIED' || resolvedStatus === 'RESOLVED_UNSATISFIED'
          ? { ...legacyResult, status: resolvedStatus }
          : legacyResult;
      }
    } else if (!existing) {
      // Older callers may send the declaration ID. Resolve only when it identifies one request.
      const cleanId = (id: string) => id.includes('__') ? id.split('__').slice(1).join('__') : id;
      const matches = (await this.schoolReviewRepo.listSupplementRequests(detail.id, 'SCHOOL')).filter(
        (request) => request.targetDeclarationId && cleanId(request.targetDeclarationId) === cleanId(supplementId)
      );
      if (matches.length === 1) existing = matches[0];
    }

    if (!legacy &&
      (!existing || existing.stage !== 'SCHOOL' ||
        (existing.individualApplicationId !== detail.id && existing.individualApplicationId !== detail.applicationCode))) {
      throw notFound();
    }
    if (existing?.status === 'CANCELLED') {
      throw ApiError.conflict('Yêu cầu đã được thu hồi.', 'SUPPLEMENT_NOT_OPEN');
    }
    const alreadyResolved = existing?.status === 'RESOLVED_SATISFIED' || existing?.status === 'RESOLVED_UNSATISFIED';
    const requestIds = new Set([supplementId, existing?.id || supplementId]);
    for (const [alias, id] of aliases) {
      if (id === existing?.id) requestIds.add(alias);
    }
    if (requestIds.size > 1 && (
      detail.currentReviewStage !== 'SCHOOL_PRELIMINARY' ||
      (staffRecord?.currentReviewStage && staffRecord.currentReviewStage !== 'SCHOOL') ||
      (staffRecord?.workspaceState?.reviewStage && staffRecord.workspaceState.reviewStage !== 'SCHOOL') ||
      (staffRecord?.schoolReviewUnitId && staffRecord.schoolReviewUnitId !== detail.schoolReviewUnitId) ||
      (studentApp?.reviewStage && studentApp.reviewStage !== 'SCHOOL')
    )) throw notFound();
    const outcome = alreadyResolved ? existing?.status : status;
    if (copies.some(row => requestIds.has(row.id) && (
      (row.resolutionStatus && row.resolutionStatus !== outcome) ||
      (row.originatingReviewStage && row.originatingReviewStage !== 'SCHOOL') ||
      (row.requestingReviewUnitId && row.requestingReviewUnitId !== detail.schoolReviewUnitId)
    ))) throw ApiError.conflict('Yêu cầu đã thay đổi. Vui lòng tải lại hồ sơ.', 'SUPPLEMENT_NOT_OPEN');
    const resolved = existing
      ? alreadyResolved ? existing : await this.schoolReviewRepo.resolveSupplementRequest(existing.id, status, actor.userId, note)
      : legacyResult;

    if (!alreadyResolved) {
      await this.schoolReviewRepo.recordAuditEvent({
        actorUserId: actor.userId,
        applicationId,
        seasonId: detail.seasonId,
        institutionId: detail.institutionId,
        schoolReviewUnitId: detail.schoolReviewUnitId,
        action: 'RESOLVE_SCHOOL_SUPPLEMENT',
        metadata: { supplementId, resolvedId: resolved.id, status, note, legacyPortalRequest: legacy },
      });
    }

    // Read the latest portal copies so a simultaneous update to another request is retained.
    const latestStudent = portalState.studentApplications[portalKey];
    const latestStaffIndex = portalState.individualStaffRecords.findIndex(isSameApplication);
    const latestStaff = portalState.individualStaffRecords[latestStaffIndex];
    const closeCopies = (requests: Array<Record<string, any>>) => requests.map((request) =>
      requestIds.has(request.id) ? {
        ...request,
        status: 'completed',
        staffStatus: 'closed',
        resolutionStatus: resolved.status,
        ...(legacy ? { resolvedAt: new Date().toISOString(), resolvedByUserId: actor.userId, resolutionNote: note } : {}),
      } : request
    );
    const studentRequests = Array.isArray(latestStudent?.supplementRequests)
      ? closeCopies(latestStudent.supplementRequests) : undefined;
    const staffRequests = Array.isArray(latestStaff?.workspaceState?.supplementRequests)
      ? closeCopies(latestStaff.workspaceState.supplementRequests) : undefined;
    const remaining = [...(staffRequests || []), ...(studentRequests || [])]
      .filter(r => r.originatingReviewStage !== 'CITY' && !r.resolutionStatus);
    const waiting = remaining.find(r => r.staffStatus === 'waiting_student' || r.status === 'active');
    const returned = remaining.find(r => r.staffStatus === 'student_returned' || r.status === 'responded');
    const siblings = school.filter(r => !requestIds.has(r.id));
    const hasWaiting = waiting || siblings.some(r => r.status === 'OPEN');
    const hasReturned = returned || siblings.some(r => r.status === 'RESUBMITTED' &&
      !remaining.some(row => (aliases.get(row.id) || row.id) === r.id && row.staffStatus === 'resumed_review'));
    const hasPending = hasWaiting || hasReturned;
    const clearSupplementState = (value: string | undefined) =>
      !hasPending && value && ['supplement_requested', 'supplement_returned', 'school_supplement', 'SCHOOL_SUPPLEMENT_REQUESTED', 'SCHOOL_SUPPLEMENT_RESUBMITTED'].includes(value)
        ? 'under_review' : value;

    if (latestStudent && studentRequests) {
      portalState.studentApplications[portalKey] = {
        ...latestStudent,
        supplementRequests: studentRequests,
        status: !hasPending && ['supplement_required', 'supplement_sent'].includes(latestStudent.status)
          ? 'under_review' : latestStudent.status,
        schoolPreliminaryStatus: clearSupplementState(latestStudent.schoolPreliminaryStatus),
      };
    }
    if (latestStaff && staffRequests) {
      portalState.individualStaffRecords[latestStaffIndex] = {
        ...latestStaff,
        workspaceState: { ...latestStaff.workspaceState, supplementRequests: staffRequests },
        schoolPreliminaryStatus: clearSupplementState(latestStaff.schoolPreliminaryStatus),
        workflowStatus: clearSupplementState(latestStaff.workflowStatus),
        ...(latestStudent && { studentApplication: submittedApplication(portalState.studentApplications[portalKey]) }),
        ...(latestStaff.supplementSummary ? {
          supplementSummary: {
            ...latestStaff.supplementSummary,
            activeStatus: hasWaiting ? 'waiting_student' : hasReturned ? 'student_returned' : null,
            latestRequest: (hasWaiting ? waiting : returned) || null,
          },
        } : {}),
      };
    }
    savePortalStateToDisk();

    return resolved;
  }

  public async respondToSupplement(
    actor: AuthenticatedActor,
    applicationId: string,
    supplementId: string,
    data: {
      explanationNote: string;
      attachedEvidenceIds: string[];
    }
  ): Promise<SupplementResponseDto> {
    const detail = await this.schoolReviewRepo.getApplicationWithReviewDetails(applicationId);
    if (!detail) {
      throw ApiError.notFound('Không tìm thấy hồ sơ xét chọn.', 'APPLICATION_NOT_FOUND');
    }

    const supplement = await this.schoolReviewRepo.getSupplementRequestById(supplementId);
    if (!supplement || supplement.individualApplicationId !== applicationId) {
      throw ApiError.notFound('Không tìm thấy yêu cầu bổ sung hồ sơ.', 'SUPPLEMENT_NOT_FOUND');
    }

    SchoolReviewPolicy.assertStudentCanRespondSupplement(actor, detail as any, supplement);

    const response = await this.schoolReviewRepo.createSupplementResponse({
      supplementRequestId: supplementId,
      responderUserId: actor.userId,
      responderNameSnapshot: actor.fullName,
      explanationNote: data.explanationNote,
      attachedEvidenceIds: data.attachedEvidenceIds,
    });

    await this.schoolReviewRepo.recordAuditEvent({
      actorUserId: actor.userId,
      applicationId,
      seasonId: detail.seasonId,
      institutionId: detail.institutionId,
      schoolReviewUnitId: detail.schoolReviewUnitId,
      action: 'RESPOND_SCHOOL_SUPPLEMENT',
      metadata: { supplementId, explanationLength: data.explanationNote.length },
    });

    return response;
  }

  public async saveRecommendation(
    actor: AuthenticatedActor,
    applicationId: string,
    recommendation: SchoolRecommendation,
    note?: string
  ): Promise<void> {
    const detail = await this.schoolReviewRepo.getApplicationWithReviewDetails(applicationId);
    if (!detail) {
      throw ApiError.notFound('Không tìm thấy hồ sơ xét chọn.', 'APPLICATION_NOT_FOUND');
    }

    SchoolReviewPolicy.assertOfficerReviewUnitScope(actor, detail as any);
    const judgments = await this.schoolReviewRepo.getCriterionJudgments(applicationId);
    const validation = SchoolReviewPolicy.validateRecommendationEligibility(
      detail as any,
      judgments,
      detail.supplementRequests || []
    );
    if (!validation.canRecommend) {
      throw ApiError.badRequest(validation.blockingReasons.join(' '), 'CANNOT_RECOMMEND');
    }

    await this.schoolReviewRepo.saveSchoolRecommendation(
      applicationId,
      recommendation,
      actor.userId,
      note
    );

    await this.schoolReviewRepo.recordAuditEvent({
      actorUserId: actor.userId,
      applicationId,
      seasonId: detail.seasonId,
      institutionId: detail.institutionId,
      schoolReviewUnitId: detail.schoolReviewUnitId,
      action: 'SAVE_SCHOOL_RECOMMENDATION',
      metadata: { recommendation, note },
    });
  }

  public async forwardToCity(
    actor: AuthenticatedActor,
    applicationId: string
  ): Promise<IndividualApplicationDto> {
    const detail = await this.schoolReviewRepo.getApplicationWithReviewDetails(applicationId);
    if (!detail) {
      throw ApiError.notFound('Không tìm thấy hồ sơ xét chọn.', 'APPLICATION_NOT_FOUND');
    }

    SchoolReviewPolicy.assertOfficerReviewUnitScope(actor, detail as any);
    SchoolReviewPolicy.assertForwardingEligibility(detail as any);

    const forwarded = await this.schoolReviewRepo.forwardApplicationToCity(
      applicationId,
      actor.userId
    );

    await this.schoolReviewRepo.recordAuditEvent({
      actorUserId: actor.userId,
      applicationId,
      seasonId: detail.seasonId,
      institutionId: detail.institutionId,
      schoolReviewUnitId: detail.schoolReviewUnitId,
      action: 'FORWARD_TO_CITY',
      metadata: {
        applicationCode: detail.applicationCode,
        forwardedBy: actor.fullName,
      },
    });

    await this.schoolReviewRepo.recordOutboxEvent({
      eventType: 'APPLICATION_FORWARDED_TO_CITY',
      payload: {
        applicationId,
        applicationCode: detail.applicationCode,
        schoolReviewUnitId: detail.schoolReviewUnitId,
        institutionId: detail.institutionId,
      },
    });

    return forwarded;
  }

  public async batchForwardToCity(
    actor: AuthenticatedActor,
    applicationIds: string[]
  ): Promise<{ forwardedCount: number; forwardedIds: string[] }> {
    const forwardedIds: string[] = [];

    for (const id of applicationIds) {
      const detail = await this.schoolReviewRepo.getApplicationWithReviewDetails(id);
      if (!detail) continue;

      try {
        SchoolReviewPolicy.assertOfficerReviewUnitScope(actor, detail as any);
        SchoolReviewPolicy.assertForwardingEligibility(detail as any);
        await this.schoolReviewRepo.forwardApplicationToCity(id, actor.userId);
        forwardedIds.push(id);
      } catch {
        // Skip applications not meeting forward preconditions in batch
      }
    }

    return {
      forwardedCount: forwardedIds.length,
      forwardedIds,
    };
  }
}
