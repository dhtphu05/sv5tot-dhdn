import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import express, { Router } from 'express';
import {
  portalState,
  type PortalAuthSessionPayload,
} from '../../src/modules/domainPortal/domainPortal.state';
import { registerIndividualReviewPortalRoutes } from '../../src/modules/domainPortal/domainPortal.individual.review.routes';

describe('School review queue summary', () => {
  const path = '/api/v2/portal/school-review/applications';
  const criteriaReview = [{ criterionId: 'ETHIC', status: 'reviewed' }];
  const workspaceState = { criterionConclusions: { ETHIC: 'passed' } };
  const schoolReviewSummary = {
    snapshot: { criteriaReview },
    decisionDocumentMetadata: { fileUrl: '/example/decision.pdf' },
  };
  const ownRecord = {
    applicationId: 'APP-SCHOOL-QUEUE-OWN',
    schoolReviewUnitId: 'unit-ued',
    schoolPreliminaryStatus: 'pending_intake',
    criteriaReview,
    workspaceState,
    schoolReviewSummary,
    criteria: [{ evidence: { fileUrl: 'data:application/pdf;base64,TEST' } }],
    otherAchievements: [],
    applicantProfileSnapshot: { fullName: 'Test Applicant' },
    studentApplication: { applicationId: 'APP-SCHOOL-QUEUE-OWN', details: 'inlined' },
  };
  const otherRecord = {
    ...ownRecord,
    applicationId: 'APP-SCHOOL-QUEUE-OTHER',
    schoolReviewUnitId: 'unit-dut',
  };
  let server: Server;
  let baseUrl: string;

  function setSession(token: string, role: string, unitId?: string): void {
    const session: PortalAuthSessionPayload = {
      authenticated: true,
      mode: 'BACKEND',
      token,
      accountType: 'STAFF',
      user: { id: token, email: 'officer@example.test', fullName: 'Test Officer', role, roleLabel: role, unitId },
    };
    portalState.sessions.set(token, session);
  }

  before(async () => {
    portalState.studentApplications = {};
    portalState.individualStaffRecords = [ownRecord, otherRecord];
    setSession('school-officer', 'SCHOOL_OFFICER', 'unit-ued');
    setSession('school-officer-no-unit', 'SCHOOL_OFFICER');
    setSession('other-staff', 'CITY_OFFICER');
    const app = express();
    const router = Router();
    registerIndividualReviewPortalRoutes(router);
    app.use('/api/v2/portal', router);
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const address = server.address();
        assert.ok(address && typeof address !== 'string');
        baseUrl = `http://127.0.0.1:${address.port}`;
        resolve();
      });
    });
  });

  after(() => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));

  function request(query: string, token?: string) {
    return fetch(baseUrl + path + query, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
  }

  it('scopes the compact list to the session unit and keeps the review inputs', async () => {
    for (const query of ['?view=summary', '?view=summary&unitId=unit-ued']) {
      const res = await request(query, 'school-officer');
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('cache-control'), 'private, no-store');
      const body = await res.json() as { count: number; data: Array<Record<string, unknown>> };
      assert.equal(body.count, 1);
      assert.deepEqual(body.data, [{
        applicationId: ownRecord.applicationId,
        schoolReviewUnitId: 'unit-ued',
        schoolPreliminaryStatus: 'pending_intake',
        criteriaReview,
        workspaceState,
        schoolReviewSummary,
      }]);
    }
  });

  it('requires a stored school officer session and forbids a different unit', async () => {
    for (const [token, query, status] of [
      [undefined, '?view=summary', 401],
      ['unrecognized-token', '?view=summary', 401],
      ['school-officer-no-unit', '?view=summary', 403],
      ['other-staff', '?view=summary', 403],
      ['school-officer', '?view=summary&unitId=unit-dut', 403],
    ] as const) {
      const res = await request(query, token);
      assert.equal(res.status, status);
      const body = await res.json() as { data?: unknown };
      assert.equal(body.data, undefined);
    }
  });

  it('keeps the existing list shape when summary is omitted', async () => {
    const res = await request('?unitId=unit-ued', 'school-officer');
    assert.equal(res.status, 200);
    const body = await res.json() as { data: Array<Record<string, unknown>> };
    assert.deepEqual(body.data[0].criteria, ownRecord.criteria);
    assert.deepEqual(body.data[0].applicantProfileSnapshot, ownRecord.applicantProfileSnapshot);
  });
});
