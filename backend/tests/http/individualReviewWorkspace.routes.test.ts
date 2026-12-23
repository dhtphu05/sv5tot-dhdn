import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import { portalState, type PortalAuthSessionPayload } from '../../src/modules/domainPortal/domainPortal.state';
import { registerIndividualReviewPortalRoutes } from '../../src/modules/domainPortal/domainPortal.individual.review.routes';

describe('Individual review workspace stages', () => {
  let server: Server;
  let baseUrl: string;
  const roles = ['SCHOOL_OFFICER', 'CITY_OFFICER', 'ADMIN'] as const;
  type Role = typeof roles[number];

  before(async () => {
    const app = express();
    const router = express.Router();
    registerIndividualReviewPortalRoutes(router);
    app.use(express.json(), router);
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', resolve);
    });
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    for (const role of roles) {
      const token = `review-workspace-test-${role}`;
      const session: PortalAuthSessionPayload = {
        authenticated: true,
        mode: 'BACKEND',
        token,
        accountType: 'STAFF',
        user: {
          id: token,
          fullName: 'Cán bộ kiểm thử',
          email: `${role.toLowerCase()}@example.test`,
          role,
          roleLabel: role,
          unitId: 'unit-ued',
        },
      };
      portalState.sessions.set(token, session);
    }
  });

  after(async () => {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  });

  const fiveCriteria = {
    ethics: true,
    academic: true,
    physical: true,
    volunteer: true,
    integration: true,
  };

  function seed(id: string, stage: 'SCHOOL' | 'CITY') {
    const isCity = stage === 'CITY';
    const preliminary = isCity ? 'forwarded_to_city' : 'preliminary_completed';
    const student = {
      applicationId: id,
      reviewStage: stage,
      status: 'under_review',
      schoolPreliminaryStatus: preliminary,
      criteria: [],
      otherAchievements: [{ id: 'decl-1', evidenceFiles: [{ id: 'evidence-1' }] }],
      supplementRequests: [{ id: 'request-1', status: 'completed' }],
    };
    const workspace = { reviewStage: stage, criterionCompletedMap: isCity ? {} : fiveCriteria };
    const staff = {
      applicationId: id,
      currentReviewStage: stage,
      workflowStatus: isCity ? 'under_review' : 'review_completed',
      schoolPreliminaryStatus: preliminary,
      schoolReviewUnitId: 'unit-ued',
      schoolReviewSummary: isCity
        ? { isForwardedToCity: true, forwardedAt: '2026-12-20T08:00:00Z', status: preliminary }
        : { isForwardedToCity: false, status: preliminary },
      workspaceState: workspace,
      studentApplication: student,
    };
    portalState.studentApplications[id] = student;
    portalState.individualStaffRecords.push(staff);
    return { student: structuredClone(student), staff: structuredClone(staff) };
  }

  function sync(
    id: string,
    role: Role,
    stage: 'SCHOOL' | 'CITY',
    details: Record<string, unknown> = {}
  ) {
    return fetch(`${baseUrl}/individual/applications/${id}/review-workspace`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer review-workspace-test-${role}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        workspaceState: { reviewStage: stage, criterionCompletedMap: fiveCriteria },
        workflowStatus: 'review_completed',
        ...details,
      }),
    });
  }

  for (const path of [
    '/individual/applications',
    '/school-review/applications',
    '/individual/applications/:id',
    '/individual/applications/:id/review-workspace',
  ]) {
    it(`keeps pending revisions private on GET ${path}`, async () => {
      const id = 'WORKSPACE-DRAFT-' + path.replaceAll('/', '-');
      const { student, staff } = seed(id, 'SCHOOL');
      const draft = { otherAchievements: [{ id: 'decl-1', evidenceFiles: [{ id: 'private-file' }] }] };
      portalState.studentApplications[id].pendingRevision = structuredClone(draft);
      const response = await fetch(baseUrl + path.replace(':id', encodeURIComponent(id)));
      assert.equal(response.status, 200);
      const { data } = await response.json();
      const row = Array.isArray(data) ? data.find(item => item.applicationId === id) : data;
      assert.deepEqual(row.studentApplication, student);
      if (row.record) assert.deepEqual(row.record.studentApplication, student);
      assert.deepEqual((row.record || row).workspaceState, staff.workspaceState);
      assert.deepEqual(portalState.studentApplications[id], { ...student, pendingRevision: draft });
    });
  }

  it('leaves the school review and evidence intact when an officer syncs a school-stage review', async () => {
    const id = 'WORKSPACE-SCHOOL-READ-ONLY';
    const beforeState = seed(id, 'SCHOOL');
    const response = await sync(id, 'CITY_OFFICER', 'SCHOOL');
    assert.equal(response.status, 409);
    assert.deepEqual(portalState.studentApplications[id], beforeState.student);
    assert.deepEqual(portalState.individualStaffRecords.find(record => record.applicationId === id), beforeState.staff);
  });

  it('keeps school completion at the school stage when an administrator saves the school workspace', async () => {
    const id = 'WORKSPACE-ADMIN-SCHOOL';
    const beforeState = seed(id, 'SCHOOL');
    const response = await sync(id, 'ADMIN', 'SCHOOL');
    assert.equal(response.status, 200);
    const student = portalState.studentApplications[id];
    assert.equal(student.reviewStage, 'SCHOOL');
    assert.equal(student.schoolPreliminaryStatus, 'preliminary_completed');
    assert.deepEqual(student.otherAchievements, beforeState.student.otherAchievements);
    assert.deepEqual(student.supplementRequests, beforeState.student.supplementRequests);
  });

  it('keeps a forwarded dossier at the city stage when an old school workspace is saved', async () => {
    const id = 'WORKSPACE-FORWARDED-OLD-SCHOOL';
    const beforeState = seed(id, 'CITY');
    const response = await sync(id, 'CITY_OFFICER', 'SCHOOL');
    assert.equal(response.status, 409);
    assert.deepEqual(portalState.studentApplications[id], beforeState.student);
    assert.deepEqual(portalState.individualStaffRecords.find(record => record.applicationId === id), beforeState.staff);
  });

  it('keeps a saved school supplement open when a normal grade update carries no pending requests', async () => {
    const id = 'WORKSPACE-SCHOOL-SUPPLEMENT-PENDING';
    seed(id, 'SCHOOL');
    const application = portalState.studentApplications[id];
    application.status = 'supplement_required';
    application.schoolPreliminaryStatus = 'supplement_requested';
    application.supplementRequests = [{ id: 'saved-supplement', status: 'active', staffStatus: 'waiting_student' }];

    const response = await sync(id, 'SCHOOL_OFFICER', 'SCHOOL');
    assert.equal(response.status, 200);
    assert.equal(portalState.studentApplications[id].status, 'supplement_required');
    assert.deepEqual(portalState.studentApplications[id].supplementRequests, [
      { id: 'saved-supplement', status: 'active', staffStatus: 'waiting_student' },
    ]);
    const record = portalState.individualStaffRecords.find(item => item.applicationId === id);
    assert.equal(record?.schoolPreliminaryStatus, 'supplement_requested');
    assert.equal(record?.supplementSummary?.activeStatus, 'waiting_student');
  });

  const pendingVolunteer = {
    id: 'school-request', status: 'active', staffStatus: 'waiting_student',
    criterionId: 'volunteer', requirementId: 'volunteer', originatingReviewStage: 'SCHOOL',
  };
  const grade = { stage: 'SCHOOL', conclusion: 'pass', concludedAt: '22/12/2026 · 20:27' };

  function seedPending(id: string, status: string) {
    seed(id, 'SCHOOL');
    const student = portalState.studentApplications[id];
    const staff = portalState.individualStaffRecords.find(row => row.applicationId === id)!;
    staff.workflowStatus = 'under_review';
    staff.schoolPreliminaryStatus = 'supplement_requested';
    staff.workspaceState.criterionCompletedMap = { ...fiveCriteria, volunteer: false };
    const request = { ...pendingVolunteer, status };
    student.supplementRequests = status === 'active' ? [request] : [];
    staff.workspaceState.supplementRequests = status === 'open' ? [request] : [];
    return { student, staff };
  }

  function schoolAction(id: string, action: 'complete' | 'forward') {
    return fetch(`${baseUrl}/school-review/applications/${id}/${action}`, {
      method: 'POST',
      headers: { authorization: 'Bearer review-workspace-test-SCHOOL_OFFICER', 'content-type': 'application/json' },
      body: JSON.stringify({ recommendation: 'recommended' }),
    });
  }

  it('after a rejected save both the compact school queue and detail expose the exact missing request', async () => {
    const id = 'WORKSPACE-RECOVER-PENDING';
    const { staff } = seedPending(id, 'active');
    assert.equal((await schoolAction(id, 'complete')).status, 409);
    const headers = { authorization: 'Bearer review-workspace-test-SCHOOL_OFFICER' };
    const queue = await fetch(baseUrl + '/school-review/applications?view=summary', { headers });
    assert.equal(queue.status, 200);
    const row = (await queue.json()).data.find((record: { applicationId: string }) => record.applicationId === id);
    assert.equal(row.studentApplication, undefined);
    assert.deepEqual(row.workspaceState.supplementRequests.map((r: { id: string }) => r.id), [pendingVolunteer.id]);
    const detail = await fetch(baseUrl + '/individual/applications/' + id + '/review-workspace', { headers });
    assert.equal(detail.status, 200);
    assert.deepEqual((await detail.json()).data.workspaceState.supplementRequests, row.workspaceState.supplementRequests);
    assert.deepEqual(staff.workspaceState.supplementRequests, []);
  });

  function recordCriterion(id: string, criterionId: string) {
    return fetch(`${baseUrl}/school-review/applications/${id}/criteria`, {
      method: 'POST',
      headers: { authorization: 'Bearer review-workspace-test-SCHOOL_OFFICER', 'content-type': 'application/json' },
      body: JSON.stringify({ criterionId, status: 'reviewed' }),
    });
  }

  it('rejects direct judgments for another school', async () => {
    const id = 'WORKSPACE-DIRECT-OTHER-UNIT';
    const { staff } = seedPending(id, 'active');
    staff.schoolReviewUnitId = 'unit-other';
    assert.equal((await recordCriterion(id, 'academic')).status, 403);
  });

  it('blocks only the pending criterion on direct judgments', async () => {
    const id = 'WORKSPACE-DIRECT-CRITERIA';
    const { staff } = seedPending(id, 'open');
    staff.criteriaReview = [
      { criterionId: 'volunteer', status: 'needs_supplement' },
      { criterionId: 'academic', status: 'not_reviewed' },
    ];
    const before = structuredClone(staff);
    const response = await recordCriterion(id, 'volunteer');
    assert.equal(response.status, 409);
    assert.equal((await response.json()).errorCode, 'SCHOOL_SUPPLEMENT_PENDING');
    assert.deepEqual(portalState.individualStaffRecords.find(row => row.applicationId === id), before);
    const other = await recordCriterion(id, 'academic');
    assert.equal(other.status, 200);
    const { data } = await other.json();
    assert.equal(data.schoolPreliminaryStatus, 'supplement_requested');
    assert.equal(data.criteriaReview[0].status, 'needs_supplement');
    assert.equal(data.criteriaReview[1].status, 'reviewed');
  });

  it('permits a direct judgment on a reply but requires acknowledgement to finish the review', async () => {
    const id = 'WORKSPACE-DIRECT-RETURNED';
    const { staff, student } = seedPending(id, 'active');
    const reply = { ...pendingVolunteer, status: 'completed', staffStatus: 'student_returned',
      responses: [{ id: 'response', respondedAt: '2026-12-19T09:16:00Z' }] };
    staff.criteriaReview = [{ criterionId: 'volunteer', status: 'supplement_returned' }];
    staff.schoolPreliminaryStatus = 'supplement_returned';
    staff.workspaceState.supplementRequests = [reply];
    student.supplementRequests = [reply];
    const response = await recordCriterion(id, 'volunteer');
    assert.equal(response.status, 200);
    const { data } = await response.json();
    assert.equal(data.schoolPreliminaryStatus, 'supplement_returned');
    assert.deepEqual(data.workspaceState.supplementRequests, [reply]);
    assert.deepEqual(portalState.studentApplications[id].supplementRequests, [reply]);
    const complete = await schoolAction(id, 'complete');
    assert.equal(complete.status, 409);
    assert.equal((await complete.json()).errorCode, 'SCHOOL_SUPPLEMENT_REVIEW_REQUIRED');
  });

  for (const status of ['active', 'open']) {
    for (const action of ['criterion', 'completion', 'map', 'workflow', 'complete', 'forward']) {
      it(`rejects ${action} against a saved ${status} whole-criterion request despite a stale client`, async () => {
        const id = `WORKSPACE-PENDING-${action}-${status}`;
        const before = structuredClone(seedPending(id, status));
        const response = action === 'complete' || action === 'forward'
          ? await schoolAction(id, action)
          : await sync(id, 'SCHOOL_OFFICER', 'SCHOOL', {
              workflowStatus: action === 'workflow' ? 'review_completed' : 'under_review',
              workspaceState: {
                reviewStage: 'SCHOOL',
                criterionCompletedMap: action === 'map' ? fiveCriteria : before.staff.workspaceState.criterionCompletedMap,
                criterionConclusions: action === 'criterion' ? { volunteer: grade } : {},
                completedAt: action === 'completion' ? grade.concludedAt : undefined,
                supplementRequests: [{ ...pendingVolunteer, status: 'completed', staffStatus: 'closed' }],
              },
            });
        assert.equal(response.status, 409);
        assert.equal((await response.json()).errorCode, 'SCHOOL_SUPPLEMENT_PENDING');
        assert.deepEqual(portalState.studentApplications[id], before.student);
        assert.deepEqual(portalState.individualStaffRecords.find(row => row.applicationId === id), before.staff);
      });
    }
  }

  for (const action of ['complete', 'forward'] as const) {
    it(`checks the school unit before ${action} and permits a resolved supplement`, async () => {
      const id = 'WORKSPACE-SCHOOL-ACTION-' + action;
      const { staff, student } = seedPending(id, 'active');
      staff.schoolReviewUnitId = 'unit-other';
      assert.equal((await schoolAction(id, action)).status, 403);
      staff.schoolReviewUnitId = 'unit-ued';
      staff.workspaceState.criterionCompletedMap = fiveCriteria;
      student.supplementRequests = [{ ...pendingVolunteer, status: 'completed', staffStatus: 'resumed_review' }];
      assert.equal((await schoolAction(id, action)).status, 200);
    });
  }

  it('preserves a past school grade when saving another criterion, but blocks changing the pending one', async () => {
    const id = 'WORKSPACE-HISTORICAL-GRADE';
    const { staff } = seedPending(id, 'open');
    staff.workspaceState.criterionCompletedMap = fiveCriteria;
    staff.workspaceState.criterionConclusions = { volunteer: grade };
    const save = (volunteer: typeof grade) => sync(id, 'SCHOOL_OFFICER', 'SCHOOL', {
      workflowStatus: 'under_review',
      workspaceState: { ...staff.workspaceState, criterionConclusions: { volunteer, academic: grade } },
    });
    const response = await save(grade);
    assert.equal(response.status, 200);
    const { data } = await response.json();
    assert.equal(data.supplementSummary.activeStatus, 'waiting_student');
    assert.equal(data.schoolPreliminaryStatus, 'supplement_requested');
    assert.deepEqual(data.workspaceState.criterionConclusions, { volunteer: grade, academic: grade });
    assert.equal((await save({ ...grade, conclusion: 'fail' })).status, 409);
  });

  it('does not treat a cancelled or city request as a pending school request', async () => {
    const id = 'WORKSPACE-NON-SCHOOL-PENDING';
    seed(id, 'SCHOOL');
    portalState.studentApplications[id].supplementRequests = [
      { ...pendingVolunteer, resolutionStatus: 'CANCELLED' },
      { ...pendingVolunteer, id: 'city', originatingReviewStage: 'CITY' },
    ];
    const response = await sync(id, 'SCHOOL_OFFICER', 'SCHOOL', {
      workspaceState: { reviewStage: 'SCHOOL', criterionCompletedMap: fiveCriteria,
        criterionConclusions: { volunteer: grade }, completedAt: grade.concludedAt },
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).data.schoolPreliminaryStatus, 'preliminary_completed');
  });

  for (const final of [false, true]) {
    it('acknowledges only the saved school return on ' + (final ? 'final completion' : 'criterion grade'), async () => {
      const id = 'WORKSPACE-RETURNED-' + final;
      seed(id, 'SCHOOL');
      const app = portalState.studentApplications[id];
      const staff = portalState.individualStaffRecords.find(r => r.applicationId === id)!;
      const reply = { id: 'real-reply', attachedEvidenceIds: ['new-file'], respondedAt: '2026-12-19T09:16:00Z' };
      const returned = { id: 'req1', criterionId: 'academic', status: 'active', originatingReviewStage: 'SCHOOL',
        staffStatus: 'student_returned', responses: [reply], studentExplanation: 'sent' };
      const waiting = { ...pendingVolunteer, id: 'req2', responses: [] };
      const requests = final ? [returned] : [returned, waiting];
      app.supplementRequests = requests;
      app.pendingRevision = { criteria: ['draft'] };
      staff.workspaceState.supplementRequests = requests;
      const now = '22/12/2026 · 20:27';
      if (!final) staff.workspaceState.criterionConclusions = { volunteer: grade };
      const workspaceState = {
        reviewStage: 'SCHOOL', criterionCompletedMap: fiveCriteria,
        criterionConclusions: Object.fromEntries(Object.keys(fiveCriteria)
          .map(k => [k, { stage: 'SCHOOL', conclusion: 'pass', concludedAt: now }])),
        completedAt: final ? now : undefined,
        supplementRequests: requests.map(r => ({ ...r, status: 'completed', staffStatus: 'resumed_review', completedAt: now })),
      };
      const stale = { ...workspaceState, supplementRequests: [{ ...workspaceState.supplementRequests[0], responses: [] }] };
      const previous = structuredClone(staff);
      const staleResponse = await sync(id, 'SCHOOL_OFFICER', 'SCHOOL', { workspaceState: stale });
      if (final) {
        assert.equal(staleResponse.status, 409);
        assert.deepEqual(portalState.individualStaffRecords.find(r => r.applicationId === id), previous);
      }
      assert.equal(portalState.studentApplications[id].supplementRequests[0].staffStatus, 'student_returned');
      for (const ws of [workspaceState, workspaceState, { ...workspaceState, supplementRequests: requests }]) {
        const response = await sync(id, 'SCHOOL_OFFICER', 'SCHOOL', { workspaceState: ws });
        assert.equal(response.status, 200);
        const { data } = await response.json();
        const saved = portalState.studentApplications[id];
        const rows = saved.supplementRequests;
        assert.equal(rows[0].staffStatus, 'resumed_review');
        assert.deepEqual(rows[0].responses, [reply]);
        assert.deepEqual(rows[1], final ? undefined : waiting);
        assert.deepEqual(saved.pendingRevision, { criteria: ['draft'] });
        assert.deepEqual(data.workspaceState.supplementRequests, rows);
        assert.equal(data.supplementSummary?.activeStatus ?? null, final ? null : 'waiting_student');
        assert.equal(data.schoolPreliminaryStatus, final ? 'preliminary_completed' : 'supplement_requested');
      }
    });
  }

  it('rejects a mismatched unit before accepting any review history or acknowledgements', async () => {
    const id = 'WORKSPACE-WRONG-UNIT';
    seed(id, 'SCHOOL');
    const record = portalState.individualStaffRecords.find(row => row.applicationId === id)!;
    record.schoolReviewUnitId = 'unit-other';
    const before = structuredClone(record);
    const response = await sync(id, 'SCHOOL_OFFICER', 'SCHOOL');
    assert.equal(response.status, 403);
    assert.deepEqual(portalState.individualStaffRecords.find(row => row.applicationId === id), before);
  });

  it('rejects a school supplement that was never created by the server', async () => {
    const id = 'WORKSPACE-STALE-SCHOOL-SUPPLEMENT';
    const beforeState = seed(id, 'SCHOOL');
    const request = { id: 'sup-req-1234567890000', status: 'active', staffStatus: 'waiting_student' };
    const response = await sync(id, 'SCHOOL_OFFICER', 'SCHOOL', {
      workspaceState: { reviewStage: 'SCHOOL', supplementRequests: [request] },
      studentSupplementCreated: request,
    });
    assert.equal(response.status, 409);
    assert.equal((await response.json() as { errorCode: string }).errorCode, 'SCHOOL_SUPPLEMENT_NOT_PERSISTED');
    assert.deepEqual(portalState.studentApplications[id], beforeState.student);
    assert.deepEqual(portalState.individualStaffRecords.find(record => record.applicationId === id), beforeState.staff);
  });

  it('keeps evidence already submitted and a newer draft when saving stale staff data', async () => {
    const id = 'WORKSPACE-SCHOOL-RECENT-EVIDENCE';
    const beforeState = seed(id, 'SCHOOL');
    const saved = portalState.studentApplications[id];
    saved.otherAchievements = [{ id: 'decl-1', evidenceFiles: [{ id: 'newly-submitted' }] }];
    saved.pendingRevision = { criteria: [], otherAchievements: [{ id: 'decl-1', evidenceFiles: [{ id: 'draft-file' }] }] };
    const currentEvidence = structuredClone(saved.otherAchievements);
    const currentDraft = structuredClone(saved.pendingRevision);

    const response = await sync(id, 'SCHOOL_OFFICER', 'SCHOOL', {
      studentApplication: { ...beforeState.student, pendingRevision: { otherAchievements: [] } },
    });

    assert.equal(response.status, 200);
    assert.deepEqual(portalState.studentApplications[id].otherAchievements, currentEvidence);
    assert.deepEqual(portalState.studentApplications[id].pendingRevision, currentDraft);
    const record = portalState.individualStaffRecords.find(item => item.applicationId === id);
    assert.deepEqual(record?.studentApplication?.otherAchievements, currentEvidence);
    assert.equal(record?.studentApplication?.pendingRevision, undefined);
    assert.equal((await response.json()).data.studentApplication.pendingRevision, undefined);
  });

  it('lets a city officer finish the five criteria after the school has forwarded the dossier', async () => {
    const id = 'WORKSPACE-FORWARDED-CITY';
    const beforeState = seed(id, 'CITY');
    const draft = { criteria: [{ id: 'draft' }] };
    portalState.studentApplications[id].pendingRevision = structuredClone(draft);
    const response = await sync(id, 'CITY_OFFICER', 'CITY', {
      studentApplication: { ...beforeState.student, pendingRevision: { criteria: [] } },
    });
    assert.equal(response.status, 200);
    const student = portalState.studentApplications[id];
    assert.equal(student.reviewStage, 'COMMITTEE');
    assert.equal(student.status, 'all_reviewed');
    assert.deepEqual(student.pendingRevision, draft);
    const { data } = await response.json();
    assert.equal(data.studentApplication.pendingRevision, undefined);
    assert.equal(data.studentApplication.status, 'all_reviewed');
    assert.deepEqual(student.otherAchievements, beforeState.student.otherAchievements);
    assert.deepEqual(student.supplementRequests, beforeState.student.supplementRequests);
  });
});
