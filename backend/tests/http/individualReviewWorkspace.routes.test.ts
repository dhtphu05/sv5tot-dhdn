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

  for (const final of [false, true]) {
    it('acknowledges only the saved school return on ' + (final ? 'final completion' : 'criterion grade'), async () => {
      const id = 'WORKSPACE-RETURNED-' + final;
      seed(id, 'SCHOOL');
      const app = portalState.studentApplications[id];
      const staff = portalState.individualStaffRecords.find(r => r.applicationId === id)!;
      const reply = { id: 'real-reply', attachedEvidenceIds: ['new-file'], respondedAt: '2026-12-19T09:16:00Z' };
      const returned = { id: 'req1', criterionId: 'academic', status: 'active', originatingReviewStage: 'SCHOOL',
        staffStatus: 'student_returned', responses: [reply], studentExplanation: 'sent' };
      const waiting = { ...returned, id: 'req2', status: 'active', staffStatus: 'waiting_student', responses: [] };
      const requests = final ? [returned] : [returned, waiting];
      app.supplementRequests = requests;
      app.pendingRevision = { criteria: ['draft'] };
      staff.workspaceState.supplementRequests = requests;
      const now = '22/12/2026 · 20:27';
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
