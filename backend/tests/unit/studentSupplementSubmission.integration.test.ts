import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { after, before, beforeEach, describe, it } from 'node:test';
import express from 'express';
import { registerIndividualStudentPortalRoutes } from '../../src/modules/domainPortal/domainPortal.individual.student.routes';
import { createDefaultCriteriaReviewList, portalState, resetDomainPortalState } from '../../src/modules/domainPortal/domainPortal.state';
import { SeasonService } from '../../src/modules/seasons/season.service';
import { errorHandlerMiddleware } from '../../src/shared/errors/errorHandler';
import { FakeIdentityRepository } from '../fakes/fakeIdentityRepository';
import { FakeSeasonRepository } from '../fakes/fakeSeasonRepository';

const applicationId = 'APP-TEST-SUPPLEMENT';
const student = { userId: 'test-owner', fullName: 'Test Student', email: 'owner@example.test' };
const criteria = ['academic', 'volunteer', 'integration'];

function file(id: string) {
  return {
    id, name: id + '.pdf', size: '1 KB', fileType: 'pdf', status: 'ready',
    uploadedAt: '01/01/2026', isNewlyAddedSupplement: true,
    url: '/api/v2/portal/evidence/' + id,
  };
}

function form(...edited: string[]) {
  return {
    applicationId,
    criteria: criteria.map((id) => {
      const requirements = [{
        id: id + '-req', allowMultipleEvidence: true,
        declarations: [{
          id: id + '-decl', value: id, status: 'ready',
          evidenceFiles: edited.includes(id) ? [file('ev-' + id)] : [],
        }],
      }];
      return { id, requirements, groups: [{ id: id + '-group', requirements: structuredClone(requirements) }] };
    }),
    otherAchievements: [],
  };
}

function seed(deadline = '2099-01-01T00:00:00Z') {
  resetDomainPortalState();
  for (const id of criteria) {
    portalState.evidenceIndex.set('ev-' + id, {
      ...file('ev-' + id), status: 'achieved', ownerTrack: 'INDIVIDUAL', applicationId,
      requirementOrCriterionId: id + '-req', remoteEvidenceId: 'remote-' + id, r2ObjectKey: 'test/' + id,
    });
  }
  const requests = criteria.slice(0, 2).map(id => ({
    id: 'req-' + id, criterionId: id, requirementId: id + '-req', declarationId: id + '-decl',
    scopeLevel: 'declaration', message: 'Bổ sung minh chứng', allowedActions: ['addEvidence'],
    status: 'active', staffStatus: 'waiting_student', deadline,
  }));
  const app = {
    ...form(), student, applicantUserId: student.userId, status: 'supplement_required',
    supplementRequests: requests, schoolPreliminaryStatus: 'supplement_requested', reviewStage: 'SCHOOL',
    pendingRevision: { criteria: form('academic', 'volunteer', 'integration').criteria, otherAchievements: [] },
  };
  portalState.studentApplications[applicationId] = app;
  portalState.individualStaffRecords.push({
    applicationId, currentReviewStage: 'SCHOOL', workflowStatus: 'supplement_requested',
    schoolPreliminaryStatus: 'supplement_requested', studentApplication: structuredClone(app),
    supplementSummary: { activeStatus: 'waiting_student' },
    workspaceState: {
      applicationId, reviewStage: 'SCHOOL', supplementRequests: structuredClone(requests),
      criterionConclusions: { ethics: { conclusion: 'pass' } },
      historyEvents: [], scopeRecords: {}, evidenceRecords: {},
    },
  });
}

function fileIds(app: Pick<ReturnType<typeof form>, 'criteria'>) {
  return app.criteria.flatMap(c => c.requirements.flatMap(r => r.declarations.flatMap(
    d => d.evidenceFiles.map(f => f.id)
  )));
}

describe('Individual supplement submission via the student portal', () => {
  const app = express();
  const server = createServer(app);
  let endpoint: string;

  before(async () => {
    app.use(express.json());
    registerIndividualStudentPortalRoutes(app, {
      identityRepo: new FakeIdentityRepository(),
      seasonService: new SeasonService(new FakeSeasonRepository()),
      authenticate(req, _res, next) {
        req.actor = {
          ...student, roles: ['STUDENT'], activeRole: 'STUDENT', sessionId: 'test-session',
          institutionId: null, schoolReviewUnitId: null,
        };
        next();
      },
    });
    app.use(errorHandlerMiddleware);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    endpoint = 'http://127.0.0.1:' + address.port + '/individual/applications/' + applicationId + '/supplement';
  });

  beforeEach(() => seed());

  after(async () => {
    resetDomainPortalState();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  async function send(requestId?: string, updatedApplication = form('academic', 'integration')) {
    const res = await fetch(endpoint, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requestId, explanation: 'Đã bổ sung', isFullyCompleted: true, updatedApplication }),
    });
    return { status: res.status, body: await res.json() };
  }

  it('publishes only the requested evidence and keeps the other request and drafts open', async () => {
    const { status, body } = await send('req-academic');
    assert.equal(status, 200, JSON.stringify(body.detail));
    assert.deepEqual(fileIds(body.application), ['ev-academic']);
    assert.deepEqual(fileIds(body.data.studentApplication), ['ev-academic']);
    assert.ok(fileIds(body.application.pendingRevision).includes('ev-integration'));
    assert.deepEqual(body.application.draftEvidenceIds.sort(), ['ev-integration','ev-volunteer']);
    assert.equal(body.success, true);
    assert.equal(body.confirmedRequestId, 'req-academic');
    assert.equal(body.application.status, 'supplement_required');
    assert.equal(body.data.supplementSummary.activeStatus, 'waiting_student');
    const requests = body.data.workspaceState.supplementRequests;
    assert.equal(requests.find((r: { id: string }) => r.id === 'req-volunteer').staffStatus, 'waiting_student');
    assert.equal(requests.find((r: { id: string }) => r.id === 'req-academic').staffStatus, 'student_returned');
  });

  it('keeps a submitted transcript when the next response comes from a stale form', async () => {
    const first = await send('req-academic', form('academic'));
    assert.equal(first.status, 200);
    const { status, body } = await send('req-volunteer', form('volunteer', 'integration'));
    assert.equal(status, 200);
    for (const current of [body.application, body.data.studentApplication, portalState.studentApplications[applicationId]]) {
      assert.deepEqual(fileIds(current), ['ev-academic', 'ev-volunteer']);
    }
    const workspace = body.data.workspaceState;
    assert.equal(body.confirmedRequestId, 'req-volunteer');
    assert.equal(body.application.status, 'supplement_sent');
    assert.equal(workspace.historyEvents.length, 2);
    assert.deepEqual(workspace.scopeRecords['decl:academic-decl'].supplementDiff.addedEvidenceIds, ['ev-academic']);
    assert.deepEqual(workspace.criterionConclusions, { ethics: { conclusion: 'pass' } });
  });

  it('retains a finalized 5/5 school assessment when answering a genuine request', async () => {
    const record = portalState.individualStaffRecords[0];
    const reviews = createDefaultCriteriaReviewList().map(c => ({ ...c, status: 'reviewed' }));
    const conclusions = Object.fromEntries(reviews.map(c => [c.criterionId, { conclusion: 'pass', reason: c.criterionId }]));
    const completed = Object.fromEntries(reviews.map(c => [c.criterionId, true]));
    const completedAt = '01/01/2026 · 09:00';
    const summary = { status: 'preliminary_completed', recommendation: 'recommended', isForwardedToCity: false };
    const scope = {
      criterionId: 'academic', requirementId: 'academic-req', declarationId: 'academic-decl',
      status: 'suitable', internalNote: 'Đã kiểm tra',
    };
    const approved = { ...record.studentApplication, schoolPreliminaryStatus: 'recommended_forwarding' };
    portalState.studentApplications[applicationId] = structuredClone(approved);
    portalState.individualStaffRecords[0] = {
      ...record, studentApplication: approved, criteriaReview: reviews, workflowStatus: 'review_completed',
      schoolPreliminaryStatus: 'recommended_forwarding', schoolReviewSummary: summary,
      workspaceState: {
        ...record.workspaceState, completedAt, criterionConclusions: conclusions, criterionCompletedMap: completed,
        scopeRecords: { 'decl:academic-decl': scope },
      },
    };
    const first = await send('req-academic');
    assert.equal(first.status, 200);
    assert.equal(first.body.data.supplementSummary.activeStatus, 'waiting_student');
    const { status, body } = await send('req-volunteer', form('volunteer'));
    assert.equal(status, 200);
    const { workspaceState, criteriaReview } = body.data;
    assert.deepEqual(workspaceState.criterionConclusions, conclusions);
    assert.deepEqual(workspaceState.criterionCompletedMap, completed);
    assert.equal(workspaceState.completedAt, completedAt);
    assert.equal(workspaceState.scopeRecords['decl:academic-decl'].status, scope.status);
    assert.equal(workspaceState.scopeRecords['decl:academic-decl'].internalNote, scope.internalNote);
    assert.equal(criteriaReview.filter((c: { status: string }) => c.status === 'reviewed').length, 5);
    assert.deepEqual(body.data.schoolReviewSummary, summary);
    assert.equal(body.data.workflowStatus, 'review_completed');
    assert.equal(body.data.schoolPreliminaryStatus, 'recommended_forwarding');
    assert.equal(body.application.schoolPreliminaryStatus, 'recommended_forwarding');
    assert.deepEqual(fileIds(body.data.studentApplication), ['ev-academic', 'ev-volunteer']);
  });

  it('allows a retry after upload verification fails and records only the successful response', async () => {
    const upload = portalState.evidenceIndex.get('ev-academic')!;
    portalState.evidenceIndex.delete(upload.id);
    const previous = structuredClone(portalState);
    const failure = await send('req-academic');
    assert.equal(failure.body.code, 'SUPPLEMENT_FILE_NOT_READY');
    assert.deepEqual(portalState, previous);
    portalState.evidenceIndex.set(upload.id, upload);
    const retry = await send('req-academic');
    assert.equal(retry.status, 200);
    assert.equal(retry.body.confirmedRequestId, 'req-academic');
    assert.equal(retry.body.data.workspaceState.historyEvents.length, 1);
    assert.deepEqual(fileIds(retry.body.application), ['ev-academic']);
  });

  it('records a double submit only once without resolving a sibling', async () => {
    const results = await Promise.all([send('req-academic'), send('req-academic')]);
    assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
    const staff = portalState.individualStaffRecords[0];
    assert.deepEqual(fileIds(staff.studentApplication), ['ev-academic']);
    assert.equal(staff.workspaceState.historyEvents.length, 1);
    assert.equal(portalState.auditLogs.filter(e => e.action === 'SUBMIT_INDIVIDUAL_SUPPLEMENT').length, 1);
    assert.equal(staff.supplementSummary.latestRequest.id, 'req-volunteer');
    assert.equal(staff.supplementSummary.activeStatus, 'waiting_student');
  });

  it('does not close a request with no attachment, edit or explanation', async () => {
    const app = portalState.studentApplications[applicationId];
    delete app.pendingRevision;
    const previous = structuredClone(portalState);
    const res = await fetch(endpoint, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requestId: 'req-academic', updatedApplication: form(), explanation: ' ' }),
    });
    assert.equal(res.status, 400);
    assert.deepEqual(portalState, previous);
  });

  it('rejects a blanket isFullyCompleted flag without a request ID', async () => {
    const previous = structuredClone(portalState);
    const { status } = await send();
    assert.ok(status >= 400 && status < 500);
    assert.deepEqual(portalState, previous);
  });

  it('rejects an expired request and leaves its draft and staff history intact', async () => {
    seed('20:00 · 21/11/2001');
    const previous = structuredClone(portalState);
    const { status, body } = await send('req-academic');
    assert.equal(status, 400);
    assert.equal(body.code, 'SUPPLEMENT_WINDOW_CLOSED');
    assert.deepEqual(portalState, previous);
  });

  it('does not mark the request complete if the selected file belongs to another application', async () => {
    const evidence = portalState.evidenceIndex.get('ev-academic')!;
    portalState.evidenceIndex.set(evidence.id, { ...evidence, applicationId: 'APP-OTHER' });
    const previous = structuredClone(portalState);
    const { status } = await send('req-academic');
    assert.ok(status >= 400 && status < 500);
    assert.deepEqual(portalState, previous);
  });

  it('preserves a newer draft when a stale browser omits its file', async () => {
    const previous = structuredClone(portalState);
    const { status } = await send('req-academic', form('volunteer'));
    assert.equal(status, 409);
    assert.deepEqual(portalState, previous);
  });

  it('does not acknowledge or partially publish an unknown request', async () => {
    const previous = structuredClone(portalState);
    const { status } = await send('req-unknown');
    assert.ok(status >= 400 && status < 500);
    assert.deepEqual(portalState, previous);
  });
});
