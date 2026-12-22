import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { dbManager } from '../../src/shared/database/prismaClient';
import { applyCityOutcome } from '../../src/modules/domainPortal/cityRecognition.outcome';
import { createDomainPortalRouter } from '../../src/modules/domainPortal/domainPortal.routes';
import { errorHandlerMiddleware } from '../../src/shared/errors/errorHandler';
import { SessionService } from '../../src/modules/sessions/session.service';
import { SeasonService } from '../../src/modules/seasons/season.service';
import { FakeIdentityRepository } from '../fakes/fakeIdentityRepository';
import { FakeInstitutionRepository } from '../fakes/fakeInstitutionRepository';
import { FakeSeasonRepository } from '../fakes/fakeSeasonRepository';
import { FakeSessionRepository } from '../fakes/fakeSessionRepository';
import { portalState } from '../../src/modules/domainPortal/domainPortal.state';

test('Only the committee may publish exactly the reviewed outcomes, without republishing prior batches', async t => {
  const app = express();
  app.use(express.json());
  t.mock.method(dbManager, 'getClient', async () => null);
  const identityRepo = new FakeIdentityRepository();
  const sessionService = new SessionService(new FakeSessionRepository(), identityRepo);
  app.use(createDomainPortalRouter({
    identityRepo, sessionService, institutionRepo: new FakeInstitutionRepository(),
    seasonService: new SeasonService(new FakeSeasonRepository()),
  }));
  app.use(errorHandlerMiddleware);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise(resolve => server.once('listening', resolve));
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const records = portalState.individualStaffRecords;
  const applications = portalState.studentApplications;
  t.after(() => {
    portalState.individualStaffRecords = records;
    portalState.studentApplications = applications;
  });
  const tokens = new Map<string, string>();
  for (const role of ['CITY_COMMITTEE', 'CITY_OFFICER', 'STUDENT'] as const) {
    const user = { id: role, email: 'test@example.invalid', fullName: role, role, roleLabel: role };
    const token = sessionService.signAccessToken({
      sub: user.id, email: user.email, fullName: user.fullName, activeRole: role, roles: [role],
      tokenFamilyId: 'test', institutionId: null, schoolReviewUnitId: null, sessionId: 'test-' + role,
    });
    tokens.set(role, token);
    const session = { authenticated: true, mode: 'BACKEND', token, accountType: 'STAFF', user } as const;
    portalState.sessions.set(token, session);
    if (role === 'CITY_COMMITTEE') portalState.sessions.set('unsigned', session);
    t.after(() => { portalState.sessions.delete(token); });
  }
  t.after(() => { portalState.sessions.delete('unsigned'); });
  const ids = ['confirmed', 'later', 'prior'];
  portalState.studentApplications = Object.fromEntries(ids.map(applicationId => [applicationId, {
    applicationId, status: applicationId === 'prior' ? 'recognized' : 'all_reviewed',
    reviewStage: 'COMMITTEE', student: { fullName: applicationId },
    applicantProfileSnapshot: { fullName: applicationId },
  }]));
  portalState.individualStaffRecords = ids.map(applicationId => ({
    applicationId,
    studentApplication: portalState.studentApplications[applicationId],
    finalResultSummary: { outcome: 'recognized', isPublished: applicationId === 'prior', decisionNumber: 'old' },
  }));
  const award = applyCityOutcome({ applicationId: 'confirmed', currentReviewStage: 'CITY' }, {
    ...portalState.studentApplications.confirmed, status: 'under_review', reviewStage: 'CITY',
    pendingRevision: { criteria: [{ id: 'draft' }] }, applicantUserId: 'STUDENT'
  }, { id: 'officer', name: 'Test' }, new Date(), false);
  portalState.individualStaffRecords[0] = award.record;
  portalState.studentApplications.confirmed = award.student;
  portalState.studentApplications.later = {
    ...portalState.studentApplications.later, status: 'recognized', councilFeedback: 'internal',
  };
  const call = (path: string, role: string, body?: object) =>
    fetch(url + path, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + (tokens.get(role) || role), 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  const publish = (role: string, decisions?: unknown) => call('/individual/results/publish', role, {
    decisions, decisionNumber: 'new',
  });
  const studentView = async (id: string) => (await (await call('/individual/applications/' + id + '/student-view', 'STUDENT')).json()).data;
  const hidden = await studentView('later');
  assert.equal(hidden.status, 'all_reviewed');
  assert.ok(!hidden.councilFeedback);
  assert.equal((await studentView('confirmed')).status, 'all_reviewed');
  const target = { applicationId: 'confirmed', outcome: 'recognized' };
  assert.equal((await publish('invalid', [target])).status, 401);
  assert.equal((await publish('unsigned', [target])).status, 401);
  assert.equal((await publish('CITY_OFFICER', [target])).status, 403);
  assert.equal((await publish('CITY_COMMITTEE')).status, 400);
  assert.equal((await publish('CITY_COMMITTEE', [target, target])).status, 400);
  const stale = { applicationId: 'later', outcome: 'not_recognized' };
  assert.equal((await publish('CITY_COMMITTEE', [target, stale])).status, 409);
  assert.equal(portalState.studentApplications.confirmed.status, 'all_reviewed');
  for (const role of ['invalid', 'STUDENT']) {
    for (const path of ['/individual/applications', '/school-review/applications']) {
      const rows = (await (await call(path, role)).json()).data;
      assert.ok(!rows.some((row: {applicationId:string}) => row.applicationId === 'confirmed'));
    }
    for (const suffix of ['', '/review-workspace']) {
      assert.ok([401, 403].includes((await call('/individual/applications/confirmed' + suffix, role)).status));
    }
  }
  const result = await publish('CITY_COMMITTEE', [target]);
  assert.equal(result.status, 200);
  assert.equal((await result.json()).publishedCount, 1);
  assert.equal(portalState.studentApplications.confirmed.status, 'recognized');
  assert.equal(portalState.studentApplications.confirmed.decisionCode, 'new');
  assert.equal((await studentView('later')).status, 'all_reviewed');
  assert.equal((await studentView('confirmed')).status, 'recognized');
  assert.equal(portalState.studentApplications.confirmed.pendingRevision.criteria[0].id, 'draft');
  assert.equal(portalState.individualStaffRecords[0].reviewedCriteriaCount, 5);
  assert.equal(portalState.individualStaffRecords.find(r => r.applicationId === 'prior')?.finalResultSummary.decisionNumber, 'old');
  assert.equal((await publish('CITY_COMMITTEE', [target])).status, 409);
  assert.equal((await call('/individual/applications/confirmed/committee-decision', 'CITY_COMMITTEE',
    { outcome: 'not_recognized' })).status, 409);
});
