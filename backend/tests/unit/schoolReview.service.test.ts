/**
 * 5TOT Đà Nẵng — School Review Service Unit Tests (Backend V2)
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { FakeIndividualApplicationRepository } from '../fakes/fakeIndividualApplicationRepository';
import { FakeSchoolReviewRepository } from '../fakes/fakeSchoolReviewRepository';
import { SchoolReviewService } from '../../src/modules/schoolReviews/schoolReview.service';
import { ResolveSupplementRequestSchema } from '../../src/modules/schoolReviews/schoolReview.schemas';
import { PrismaSchoolReviewRepository } from '../../src/modules/schoolReviews/prismaSchoolReview.repository';
import type { AuthenticatedActor } from '../../src/modules/authorization/authorization.types';
import type { IndividualApplicationDto } from '../../src/modules/individualApplications/individualApplication.types';
import { portalState } from '../../src/modules/domainPortal/domainPortal.state';

describe('Backend V2: School Review Service Unit Tests', () => {
  let appRepo: FakeIndividualApplicationRepository;
  let reviewRepo: FakeSchoolReviewRepository;
  let service: SchoolReviewService;

  const mockOfficer: AuthenticatedActor = {
    userId: 'user-officer-udn',
    email: 'officer@udn.vn',
    fullName: 'Cán bộ UDN',
    activeRole: 'SCHOOL_OFFICER',
    roles: ['SCHOOL_OFFICER'],
    institutionId: 'inst-dut',
    schoolReviewUnitId: 'unit-udn',
    sessionId: 'sess-officer-udn',
  };

  const otherUnitOfficer: AuthenticatedActor = {
    userId: 'user-officer-dtu',
    email: 'officer@dtu.vn',
    fullName: 'Cán bộ DTU',
    activeRole: 'SCHOOL_OFFICER',
    roles: ['SCHOOL_OFFICER'],
    institutionId: 'inst-dtu',
    schoolReviewUnitId: 'unit-dtu',
    sessionId: 'sess-officer-dtu',
  };

  const studentActor: AuthenticatedActor = {
    userId: 'user-student-1',
    email: 'student@dut.udn.vn',
    fullName: 'Nguyễn Văn A',
    activeRole: 'STUDENT',
    roles: ['STUDENT'],
    institutionId: 'inst-dut',
    schoolReviewUnitId: 'unit-udn',
    sessionId: 'sess-student-1',
  };

  beforeEach(async () => {
    appRepo = new FakeIndividualApplicationRepository();
    reviewRepo = new FakeSchoolReviewRepository(appRepo);
    service = new SchoolReviewService(reviewRepo, appRepo);

    // Seed a submitted application in unit-udn
    const app: IndividualApplicationDto = {
      id: 'app-udn-001',
      applicationCode: 'HS-2026-001',
      seasonId: 'season-2025-2026',
      applicantUserId: 'user-student-1',
      institutionId: 'inst-dut',
      schoolReviewUnitId: 'unit-udn',
      facultyName: 'Khoa CNTT',
      className: '21TCLC_DT1',
      academicYear: '2025-2026',
      studentCodeSnapshot: '102210001',
      fullNameSnapshot: 'Nguyễn Văn A',
      declaredCriteriaCount: 5,
      totalEvidenceCount: 6,
      currentReviewStage: 'SCHOOL_PRELIMINARY',
      schoolPreliminaryStatus: 'PENDING_SCHOOL_REVIEW',
      cityWorkflowStatus: 'NOT_AT_CITY',
      submittedToSchoolAt: new Date(),
      openSupplementCount: 0,
      version: 1,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    appRepo.applications.set(app.id, app);
  });

  afterEach(() => {
    delete portalState.studentApplications['HS-2026-001'];
    portalState.individualStaffRecords = portalState.individualStaffRecords.filter(
      (record) => record.applicationId !== 'HS-2026-001'
    );
  });

  function seedSchoolSupplements(requests: Array<Record<string, unknown>>) {
    const student = {
      applicationId: 'HS-2026-001',
      reviewStage: 'SCHOOL',
      status: 'supplement_required',
      schoolPreliminaryStatus: 'recommended_forwarding',
      supplementRequests: requests.map((request) => ({ ...request })),
    };
    const staff = {
      applicationId: 'HS-2026-001',
      currentReviewStage: 'SCHOOL',
      schoolReviewUnitId: 'unit-udn',
      schoolPreliminaryStatus: 'recommended_forwarding',
      workflowStatus: 'review_completed',
      workspaceState: {
        reviewStage: 'SCHOOL',
        supplementRequests: requests.map((request) => ({ ...request })),
      },
    };
    portalState.studentApplications[student.applicationId] = student;
    portalState.individualStaffRecords.push(staff);
    return { student, staff };
  }

  it('lists applications scoped to officer review unit', async () => {
    const queue = await service.getQueue(mockOfficer, { page: 1, limit: 10 });
    assert.equal(queue.data.length, 1);
    assert.equal(queue.data[0].id, 'app-udn-001');

    // Other unit officer sees 0
    const otherQueue = await service.getQueue(otherUnitOfficer, { page: 1, limit: 10 });
    assert.equal(otherQueue.data.length, 0);
  });

  it('denies cross-unit access to application details', async () => {
    await assert.rejects(
      async () => service.getApplicationDetail(otherUnitOfficer, 'app-udn-001'),
      (err: any) => err.status === 403
    );
  });

  it('records criterion judgment successfully', async () => {
    const judgment = await service.saveCriterionJudgment(
      mockOfficer,
      'app-udn-001',
      'ACADEMIC',
      'SUITABLE',
      'Điểm GPA 3.6 xuất sắc'
    );
    assert.equal(judgment.criterionCode, 'ACADEMIC');
    assert.equal(judgment.judgmentStatus, 'SUITABLE');
    assert.equal(judgment.reviewerUserId, mockOfficer.userId);
  });

  it('handles supplement request and student response cycle', async () => {
    const supplement = await service.requestSupplement(mockOfficer, 'app-udn-001', {
      criterionOrReqCode: 'VOLUNTEER',
      scopeType: 'CRITERION_OR_REQUIREMENT',
      requestReason: 'Cần bổ sung minh chứng Giấy chứng nhận hiến máu đợt 2.',
    });
    assert.equal(supplement.status, 'OPEN');

    // Student responds
    const response = await service.respondToSupplement(
      studentActor,
      'app-udn-001',
      supplement.id,
      {
        explanationNote: 'Em xin gửi bổ sung ảnh chụp Giấy chứng nhận hiến máu tình nguyện.',
        attachedEvidenceIds: ['ev-blood-01'],
      }
    );
    assert.equal(response.attachedEvidenceIds.length, 1);

    // Officer resolves
    const resolved = await service.resolveSupplement(
      mockOfficer,
      'app-udn-001',
      supplement.id,
      'RESOLVED_SATISFIED',
      'Đã xác minh minh chứng hợp lệ'
    );
    assert.equal(resolved.status, 'RESOLVED_SATISFIED');
  });

  const createOpen = (targetDeclarationId = 'decl-1') => service.requestSupplement(mockOfficer, 'app-udn-001', {
    criterionOrReqCode: 'academic-gpa',
    scopeType: 'DECLARATION_ITEM',
    targetDeclarationId,
    requestReason: 'Yêu cầu bảng điểm',
  });
  const recall = (id: string) => service.resolveSupplement(mockOfficer, 'app-udn-001', id, 'CANCELLED');
  const waiting = (id: string, declarationId = 'decl-1') => ({
    id, declarationId, requirementId: 'academic-gpa', criterionId: 'academic', message: 'Yêu cầu bảng điểm',
    status: 'active', staffStatus: 'waiting_student',
  });

  it('releases one of ten slots on exact recall, even when repeated or followed by a stale grade', async () => {
    const { status } = ResolveSupplementRequestSchema.parse({ status: 'CANCELLED' });
    const first = await createOpen();
    for (let i = 2; i <= 10; i++) await createOpen('decl-' + i);
    await assert.rejects(() => createOpen('decl-11'), { code: 'TOO_MANY_OPEN_SUPPLEMENTS' });
    const resolved = await service.resolveSupplement(mockOfficer, 'app-udn-001', first.id, status);
    assert.equal(resolved.status, 'CANCELLED');
    assert.equal((await recall(first.id)).status, 'CANCELLED');
    await assert.rejects(() => service.resolveSupplement(mockOfficer, 'app-udn-001', first.id, 'RESOLVED_SATISFIED'),
      { code: 'SUPPLEMENT_NOT_OPEN' });
    assert.equal(reviewRepo.supplementRequests.get(first.id)?.status, 'CANCELLED');
    assert.equal(reviewRepo.auditEvents.filter(event => event.action === 'CANCEL_SCHOOL_SUPPLEMENT').length, 1);
    assert.equal(appRepo.applications.get('app-udn-001')?.openSupplementCount, 9);
    assert.equal((await createOpen('decl-11')).status, 'OPEN');
  });

  it('cancels only a verified legacy pair and keeps the other scope, grades and files', async () => {
    const first = await createOpen();
    const second = await createOpen('decl-2');
    const legacy = waiting('sup-req-' + (first.requestedAt.getTime() + 450));
    const sibling = waiting(second.id, 'decl-2');
    const { staff, student } = seedSchoolSupplements([waiting(first.id), legacy, sibling]);
    Object.assign(staff, {
      criteriaReview: [{ criterionId: 'academic', status: 'needs_supplement' }],
      supplementSummary: { activeStatus: 'waiting_student', latestRequest: legacy },
      reviewedCriteriaCount: 5,
    });
    Object.assign(staff.workspaceState, {
      scopeRecords: {
        'decl:decl-1': { status: 'needs_supplement' },
        'decl:decl-2': { status: 'needs_supplement' },
      },
      criterionConclusions: { ethics: { conclusion: 'pass' } },
      evidenceRecords: { evidence: { status: 'suitable' } },
    });
    Object.assign(student, { pendingRevision: { criteria: ['evidence-2'] }, criteria: ['evidence'],
      schoolPreliminaryStatus: 'SCHOOL_SUPPLEMENT_REQUESTED' });
    const result = await recall(legacy.id);
    assert.equal(result.id, legacy.id);
    assert.equal(result.status, 'CANCELLED');
    assert.equal(reviewRepo.supplementRequests.get(first.id)?.status, 'CANCELLED');
    assert.equal(reviewRepo.supplementRequests.get(second.id)?.status, 'OPEN');
    const saved = portalState.individualStaffRecords.find(s => s.applicationId === staff.applicationId)!;
    assert.equal(saved.workspaceState.scopeRecords['decl:decl-1'].status, 'not_reviewed');
    assert.equal(saved.workspaceState.scopeRecords['decl:decl-2'].status, 'needs_supplement');
    assert.deepEqual(saved.workspaceState.criterionConclusions, { ethics: { conclusion: 'pass' } });
    assert.deepEqual(saved.workspaceState.evidenceRecords, { evidence: { status: 'suitable' } });
    assert.equal(saved.supplementSummary.latestRequest.id, sibling.id);
    assert.equal(saved.criteriaReview[0].status, 'needs_supplement');
    const submitted = portalState.studentApplications[student.applicationId];
    assert.deepEqual(submitted.criteria, ['evidence']);
    assert.deepEqual(submitted.pendingRevision, { criteria: ['evidence-2'] });
    for (const copies of [submitted.supplementRequests, saved.workspaceState.supplementRequests]) {
      assert.equal(copies[0].resolutionStatus, 'CANCELLED');
      assert.equal(copies[1].resolutionStatus, 'CANCELLED');
      assert.deepEqual(copies[2], sibling);
    }
    await recall(second.id);
    const updated = portalState.individualStaffRecords.find(s => s.applicationId === staff.applicationId)!;
    assert.equal(updated.supplementSummary.activeStatus, null);
    assert.equal(updated.criteriaReview[0].status, 'not_reviewed');
    assert.equal(updated.schoolPreliminaryStatus, 'recommended_forwarding');
    assert.equal(updated.reviewedCriteriaCount, 5);
    assert.equal(portalState.studentApplications[student.applicationId].status, 'under_review');
    assert.equal(portalState.studentApplications[student.applicationId].schoolPreliminaryStatus, 'recommended_forwarding');
  });

  it('rejects ambiguous, cross-unit, declaration-only, and already answered recalls', async () => {
    const open = await createOpen();
    await assert.rejects(() => service.resolveSupplement(otherUnitOfficer, 'app-udn-001', open.id, 'CANCELLED'),
      { code: 'CROSS_UNIT_FORBIDDEN' });
    await assert.rejects(() => recall('decl-1'), { code: 'SUPPLEMENT_NOT_FOUND' });
    const legacy = waiting('sup-req-' + open.requestedAt.getTime());
    const { student } = seedSchoolSupplements([waiting(open.id), legacy]);
    student.supplementRequests[1].staffStatus = 'student_returned';
    await assert.rejects(() => recall(open.id), { code: 'SUPPLEMENT_NOT_OPEN' });
    assert.equal(reviewRepo.supplementRequests.get(open.id)?.status, 'OPEN');
    student.supplementRequests[1].staffStatus = 'waiting_student';
    const second = await createOpen();
    reviewRepo.supplementRequests.set(second.id, { ...second, requestedAt: open.requestedAt });
    await assert.rejects(() => recall(legacy.id), { code: 'SUPPLEMENT_RECALL_AMBIGUOUS' });
    assert.equal(reviewRepo.supplementRequests.get(open.id)?.status, 'OPEN');
    assert.equal(reviewRepo.supplementRequests.get(second.id)?.status, 'OPEN');
  });

  it('never cancels returned or graded requests', async () => {
    const first = await createOpen();
    await service.respondToSupplement(studentActor, 'app-udn-001', first.id, {
      explanationNote: 'Đã bổ sung.', attachedEvidenceIds: ['ev-1'],
    });
    await assert.rejects(() => recall(first.id), { code: 'SUPPLEMENT_NOT_OPEN' });
    await service.resolveSupplement(mockOfficer, 'app-udn-001', first.id, 'RESOLVED_SATISFIED');
    await assert.rejects(() => recall(first.id), { code: 'SUPPLEMENT_NOT_OPEN' });
    assert.equal(reviewRepo.supplementRequests.get(first.id)?.status, 'RESOLVED_SATISFIED');
  });

  it('fails closed when an older ID for the same message and declaration cannot be linked safely', async () => {
    const canonical = await createOpen('app__decl-1');
    const legacy = waiting('sup-req-' + (canonical.requestedAt.getTime() + 4600));
    seedSchoolSupplements([waiting(canonical.id), legacy]);
    await assert.rejects(() => recall(canonical.id), { code: 'SUPPLEMENT_RECALL_AMBIGUOUS' });
    await assert.rejects(() => recall(legacy.id), { code: 'SUPPLEMENT_RECALL_AMBIGUOUS' });
    assert.equal(reviewRepo.supplementRequests.get(canonical.id)?.status, 'OPEN');
  });

  it('retains the returned sibling, a completed recommendation and the original recall history on retry', async () => {
    const { student, staff } = seedSchoolSupplements([
      waiting('old-only'),
      { ...waiting('returned', 'decl-2'), staffStatus: 'student_returned', status: 'completed', respondedAt: 'today' },
    ]);
    Object.assign(staff, {
      workflowStatus: 'supplement_requested',
      criteriaReview: [{ criterionId: 'academic', status: 'needs_supplement' }],
    });
    await recall('old-only');
    const updated = portalState.individualStaffRecords.find(s => s.applicationId === staff.applicationId)!;
    assert.equal(updated.workflowStatus, 'supplement_returned');
    assert.equal(updated.supplementSummary.activeStatus, 'student_returned');
    assert.equal(updated.criteriaReview[0].status, 'supplement_returned');
    assert.equal(portalState.studentApplications[student.applicationId].schoolPreliminaryStatus, 'recommended_forwarding');
    await recall('old-only');
    assert.equal(reviewRepo.auditEvents.length, 1);
    assert.equal(portalState.individualStaffRecords.find(s => s.applicationId === staff.applicationId)?.workspaceState.historyEvents.length, 1);
    await assert.rejects(() => recall('returned'), { code: 'SUPPLEMENT_NOT_OPEN' });
  });

  it('preserves a second canonical request for the same scope and clears a prefixed scope only after the last recall', async () => {
    const first = await createOpen('app__decl-1');
    const second = await createOpen('app__decl-1');
    const { staff } = seedSchoolSupplements([waiting(first.id), waiting(second.id)]);
    Object.assign(staff.workspaceState, {
      scopeRecords: { 'decl:app__decl-1': { status: 'needs_supplement' } },
    });
    const saved = () => portalState.individualStaffRecords.find(s => s.applicationId === staff.applicationId)!;
    await recall(first.id);
    assert.equal(saved().workspaceState.scopeRecords['decl:app__decl-1'].status, 'needs_supplement');
    await recall(second.id);
    assert.equal(saved().workspaceState.scopeRecords['decl:app__decl-1'].status, 'not_reviewed');
  });

  it('rejects a lost race before changing counters or creating a student response', async () => {
    const repo = new PrismaSchoolReviewRepository();
    const predicates: Record<string, any>[] = [];
    const tx = {
      supplementRequest: {
        updateMany: async ({ where }: { where: Record<string, unknown> }) => {
          predicates.push(where);
          return { count: 0 };
        },
      },
    };
    Object.assign(repo, { getPrisma: async () => ({ $transaction: (fn: Function) => fn(tx) }) });
    await assert.rejects(() => repo.resolveSupplementRequest('matched-id', 'CANCELLED', mockOfficer.userId),
      { code: 'SUPPLEMENT_NOT_OPEN' });
    await assert.rejects(() => repo.createSupplementResponse({
      supplementRequestId: 'matched-id', responderUserId: 'student', responderNameSnapshot: 'Student',
      explanationNote: 'Đã phản hồi.', attachedEvidenceIds: [],
    }), { code: 'SUPPLEMENT_NOT_OPEN' });
    assert.equal(predicates.length, 2);
    assert.deepEqual(predicates[0].responses, { none: {} });
    for (const where of predicates) {
      assert.equal(where.status, 'OPEN');
      assert.equal(where.id, 'matched-id');
      assert.equal(where.stage, 'SCHOOL');
    }
  });

  it('acknowledges an already completed portal-only request without changing any sibling', async () => {
    const { student, staff } = seedSchoolSupplements([
      { id: 'legacy-school-request', status: 'completed', staffStatus: 'resumed_review' },
      { id: 'other-school-request', status: 'active', staffStatus: 'waiting_student' },
    ]);
    const original = structuredClone({ student, staff });

    const resolved = await service.resolveSupplement(
      mockOfficer, 'app-udn-001', 'legacy-school-request', 'RESOLVED_SATISFIED'
    );

    assert.equal(resolved.id, 'legacy-school-request');
    assert.deepEqual({ student, staff }, original);
    assert.equal(reviewRepo.auditEvents.length, 0);
    assert.equal(reviewRepo.supplementRequests.size, 0);
  });

  it('closes the exact active school request and preserves portal and canonical siblings', async () => {
    const open = await service.requestSupplement(mockOfficer, 'app-udn-001', {
      criterionOrReqCode: 'VOLUNTEER',
      scopeType: 'DECLARATION_ITEM',
      targetDeclarationId: 'shared-declaration',
      requestReason: 'Yêu cầu bổ sung cùng mục kê khai còn mở.',
    });
    const { student, staff } = seedSchoolSupplements([
      { id: 'legacy-school-request', status: 'active', staffStatus: 'student_returned', declarationId: 'shared-declaration' },
      { id: open.id, status: 'active', staffStatus: 'waiting_student', declarationId: 'shared-declaration' },
    ]);
    const untouched = structuredClone(student.supplementRequests[1]);

    const resolved = await service.resolveSupplement(
      mockOfficer, 'app-udn-001', 'legacy-school-request', 'RESOLVED_SATISFIED', 'Đã đối chiếu.'
    );

    assert.equal(resolved.status, 'RESOLVED_SATISFIED');
    const savedStudent = portalState.studentApplications[student.applicationId];
    const savedStaff = portalState.individualStaffRecords.find((record) => record.applicationId === staff.applicationId);
    assert.equal(savedStudent.supplementRequests[0].staffStatus, 'closed');
    assert.equal(savedStaff?.workspaceState.supplementRequests[0].status, 'completed');
    assert.deepEqual(savedStudent.supplementRequests[1], untouched);
    assert.deepEqual(savedStaff?.workspaceState.supplementRequests[1], untouched);
    assert.equal(reviewRepo.supplementRequests.get(open.id)?.status, 'OPEN');
    assert.equal(savedStudent.status, 'supplement_required');
    assert.equal(savedStaff?.schoolPreliminaryStatus, 'recommended_forwarding');
    assert.equal(savedStaff?.workflowStatus, 'review_completed');
    assert.equal(reviewRepo.auditEvents.at(-1)?.action, 'RESOLVE_SCHOOL_SUPPLEMENT');
  });

  it('rejects a portal-only request without a matching school-stage copy', async () => {
    const { student, staff } = seedSchoolSupplements([
      { id: 'legacy-school-request', status: 'active', originatingReviewStage: 'CITY' },
    ]);
    const original = structuredClone({ student, staff });

    await assert.rejects(
      () => service.resolveSupplement(mockOfficer, 'app-udn-001', 'legacy-school-request', 'RESOLVED_SATISFIED'),
      { code: 'SUPPLEMENT_NOT_FOUND' }
    );
    assert.deepEqual({ student, staff }, original);
  });

  for (const incoming of ['legacy', 'canonical', 'ambiguous', 'cancelled', 'contradiction', 'returned']) {
    it('synchronizes only a unique school supplement pair via ' + incoming, async () => {
      const { portalState } = await import('../../src/modules/domainPortal/domainPortal.state');
      const code = 'HS-2026-001';
      const data = {
        criterionOrReqCode: 'academic-gpa', scopeType: 'CRITERION_OR_REQUIREMENT' as const,
        targetDeclarationId: code + '__decl-7', requestReason: 'Bổ sung bảng điểm',
      };
      const request = await service.requestSupplement(mockOfficer, 'app-udn-001', data);
      const legacy = { id: 'sup-req-' + request.requestedAt.getTime(), originatingReviewStage: 'SCHOOL',
        requirementId: data.criterionOrReqCode, declarationId: 'decl-7', message: data.requestReason,
        status: 'completed', staffStatus: 'student_returned', responses: [{ id: 'real-reply' }],
        ...(incoming === 'cancelled' && { resolutionStatus: 'CANCELLED' }),
        ...(incoming === 'contradiction' && { resolutionStatus: 'RESOLVED_UNSATISFIED' }) };
      const canonical = { ...legacy, id: request.id, resolutionStatus: undefined, status: 'active', staffStatus: 'waiting_student', responses: [] };
      const sibling = { ...canonical, id: 'another', declarationId: 'decl-8',
        ...(incoming === 'returned' && { status: 'completed', staffStatus: 'student_returned' }) };
      const supplementRequests = [legacy, canonical, sibling];
      const staff = { applicationId: code, currentReviewStage: 'SCHOOL', schoolReviewUnitId: 'unit-udn',
        supplementSummary: { latestRequest: canonical, activeStatus: 'waiting_student' },
        workspaceState: { reviewStage: 'SCHOOL', supplementRequests } };
      const previous = portalState.individualStaffRecords;
      const oldStudent = portalState.studentApplications[code];
      portalState.studentApplications[code] = { applicationId: code, reviewStage: 'SCHOOL', supplementRequests, pendingRevision: { note: 'private draft' } };
      portalState.individualStaffRecords = [staff];
      try {
        if (incoming === 'cancelled' || incoming === 'contradiction') {
          for (const id of [legacy.id, request.id]) {
            await assert.rejects(service.resolveSupplement(mockOfficer, 'app-udn-001', id, 'RESOLVED_SATISFIED'),
              (e: any) => e.status === 409);
            assert.equal(reviewRepo.supplementRequests.get(request.id)?.status, 'OPEN');
          }
          return;
        }
        if (incoming === 'ambiguous') {
          reviewRepo.supplementRequests.set('second', { ...request, id: 'second' });
          await assert.rejects(service.resolveSupplement(mockOfficer, 'app-udn-001', legacy.id, 'RESOLVED_SATISFIED'),
            (e: any) => e.status === 409);
          assert.equal(reviewRepo.supplementRequests.get(request.id)?.status, 'OPEN');
          assert.equal(reviewRepo.supplementRequests.get('second')?.status, 'OPEN');
          return;
        }
        await service.resolveSupplement(mockOfficer, 'app-udn-001', incoming === 'legacy' ? legacy.id : request.id,
          'RESOLVED_SATISFIED');
        assert.equal(reviewRepo.supplementRequests.get(request.id)?.status, 'RESOLVED_SATISFIED');
        assert.equal(portalState.studentApplications[code].pendingRevision.note, 'private draft');
        assert.equal(portalState.individualStaffRecords[0].studentApplication.pendingRevision, undefined);
        assert.equal(portalState.individualStaffRecords[0].supplementSummary.activeStatus, sibling.staffStatus);
        assert.equal(portalState.individualStaffRecords[0].supplementSummary.latestRequest.id, sibling.id);
        for (const rows of [portalState.studentApplications[code].supplementRequests,
          portalState.individualStaffRecords[0].workspaceState.supplementRequests]) {
          assert.deepEqual(rows.map((r: any) => r.staffStatus), ['closed', 'closed', sibling.staffStatus]);
          assert.deepEqual(rows[0].responses, [{ id: 'real-reply' }]);
          assert.deepEqual(rows[2], sibling);
        }
      } finally {
        portalState.individualStaffRecords = previous;
        if (oldStudent) portalState.studentApplications[code] = oldStudent;
        else delete portalState.studentApplications[code];
      }
    });
  }

  it('forwards recommended application to city and updates status', async () => {
    // Save 5 judgments
    for (const code of ['ETHICS', 'ACADEMIC', 'PHYSICAL', 'VOLUNTEER', 'INTEGRATION'] as const) {
      await service.saveCriterionJudgment(mockOfficer, 'app-udn-001', code, 'SUITABLE');
    }

    // Save recommendation
    await service.saveRecommendation(mockOfficer, 'app-udn-001', 'recommended', 'Đủ điều kiện xét cấp TP');

    // Forward to City
    const forwarded = await service.forwardToCity(mockOfficer, 'app-udn-001');
    assert.equal(forwarded.schoolPreliminaryStatus, 'FORWARDED_TO_CITY');
    assert.equal(forwarded.cityWorkflowStatus, 'CITY_UNASSIGNED');
    assert.equal(forwarded.currentReviewStage, 'CITY_REVIEW');
  });

  it('Dịch vụ 1: dispatches supplement request email and in-app notification to student', async () => {
    const dispatchedEmails: unknown[] = [];
    const mockEmailService = {
      send: async () => ({
        success: true,
        originalRecipient: '',
        effectiveRecipient: '',
        isRerouted: false,
        timestamp: new Date().toISOString(),
      }),
      sendPasswordResetEmail: async () => ({
        success: true,
        originalRecipient: '',
        effectiveRecipient: '',
        isRerouted: false,
        timestamp: new Date().toISOString(),
      }),
      sendSupplementRequestEmail: async (data: unknown) => {
        dispatchedEmails.push(data);
        return {
          success: true,
          originalRecipient: '102210001@edu.vn',
          effectiveRecipient: '102210001@edu.vn',
          isRerouted: false,
          timestamp: new Date().toISOString(),
        };
      },
    };

    const serviceWithEmail = new SchoolReviewService(reviewRepo, appRepo, mockEmailService);
    await serviceWithEmail.requestSupplement(mockOfficer, 'app-udn-001', {
      criterionOrReqCode: 'TC4',
      scopeType: 'CRITERION_OR_REQUIREMENT',
      requestReason: 'Cần bổ sung minh chứng hiến máu đợt 2.',
    });

    // Check In-App Notification
    assert.ok(reviewRepo.notifications.length >= 1);
    const notif = reviewRepo.notifications[reviewRepo.notifications.length - 1];
    assert.equal(notif.recipientUserId, 'user-student-1');
    assert.equal(notif.category, 'SUPPLEMENT_REQUESTED');

    // Check Email Dispatch
    assert.equal(dispatchedEmails.length, 1);
    const sentData = dispatchedEmails[0] as any;
    assert.equal(sentData.to, '102210001@edu.vn');
    assert.equal(sentData.applicationCode, 'HS-2026-001');
    assert.equal(sentData.criterionOrReqCode, 'TC4');
    assert.equal(sentData.requestReason, 'Cần bổ sung minh chứng hiến máu đợt 2.');
  });
});
