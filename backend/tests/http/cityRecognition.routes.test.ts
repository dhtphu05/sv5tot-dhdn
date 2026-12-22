import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { it } from 'node:test';
import express from 'express';
import { createDomainPortalRouter } from '../../src/modules/domainPortal/domainPortal.routes';
import { portalState } from '../../src/modules/domainPortal/domainPortal.state';
import { dbManager } from '../../src/shared/database/prismaClient';
import { SeasonService } from '../../src/modules/seasons/season.service';
import { SessionService } from '../../src/modules/sessions/session.service';
import { errorHandlerMiddleware } from '../../src/shared/errors/errorHandler';
import { FakeIdentityRepository } from '../fakes/fakeIdentityRepository';
import { FakeInstitutionRepository } from '../fakes/fakeInstitutionRepository';
import { FakeSeasonRepository } from '../fakes/fakeSeasonRepository';
import { FakeSessionRepository } from '../fakes/fakeSessionRepository';
import type { SystemRoleCode } from '../../src/modules/identity/identity.types';

const season = { id: 'season-2025-2026', code: '2025-2026' };
const actor = 'CITY_OFFICER';
const unit = 'unit-due';
const row = { studentCode: '0102', fullName: 'Sinh Viên A', school: 'Trường Đại học Kinh tế', className: '24A' };
const id = 'APP-2026-DN-0102';

function fixture() {
  const student = { applicationId: id, status: 'under_review', schoolReviewUnitId: unit, seasonId: season.id,
    submittedAt: '2026-11-10', student: { studentId: row.studentCode, fullName: row.fullName, university: row.school, class: row.className },
    applicantProfileSnapshot: { className: row.className, institutionName: row.school }, pendingRevision: { files: ['preserve'] } };
  const rec = { applicationId: id, schoolReviewUnitId: unit, currentReviewStage: 'CITY',
    schoolReviewSummary: { isForwardedToCity: true, forwardedAt: '2026-12-20' }, workspaceState: { reviewStage: 'CITY' } };
  portalState.studentApplications = { [id]: student, draft: { ...student, applicationId: 'draft', status: 'draft' },
    old: { ...student, applicationId: 'old', seasonId: 'season-2024-2025' } };
  portalState.individualStaffRecords = [rec, { ...rec, applicationId: 'draft' }, { ...rec, applicationId: 'old' }];
}

it('requires a signed UDN officer session, validates lists, checks fresh state and protects decisions', async (t) => {
  fixture();
  const identityRepo = new FakeIdentityRepository();
  const sessionService = new SessionService(new FakeSessionRepository(), identityRepo);
  function token(role: SystemRoleCode) {
    const user = { id: 'fixture-' + role, email: 'private@example.test', fullName: 'Fixture', role, roleLabel: role };
    const value = sessionService.signAccessToken({
      sub: user.id, email: user.email, fullName: user.fullName, activeRole: role, roles: [role],
      tokenFamilyId: 'test', institutionId: null, schoolReviewUnitId: null, sessionId: 'test-' + role,
    });
    portalState.sessions.set(value, { authenticated: true, mode: 'BACKEND', token: value, accountType: 'STAFF', user });
    return value;
  }
  let failWrite = false;
  let forwarded = true;
  let relational: object[] = [];
  let alreadySent = true;
  const audits: object[] = [];
  const pending = new Map<string, object>();
  const db = {
    awardSeason: { findFirstOrThrow: async () => season },
    individualApplication: { findMany: async () => relational },
    schoolForwardingBatch: { findMany: async () => alreadySent ? [{ schoolReviewUnitId: unit }] : [] },
    auditLogEvent: { create: async (entry: object) => { if (failWrite) throw Error('rollback'); audits.push(entry); } },
    $queryRaw: async (sql: TemplateStringsArray) => {
      if (sql.join('').includes('WITH sent')) return forwarded
        ? [{ applicationId: id, unitId: unit, batchId: 'official', submittedAt: new Date('2026-12-20'), documentAvailable: false }] : [];
      if (sql.join('').includes('city_recognition_pending')) return Array.from(pending.values()).map(payload => ({ payload }));
      return [];
    },
    $executeRaw: async (sql: TemplateStringsArray, ...args: string[]) => {
      if (args[0] === 'city_recognition_pending') pending.set(args[1], JSON.parse(args[2]));
      if (sql.join('').includes('DELETE FROM')) pending.clear();
      return 1;
    },
    $transaction: async (fn: (tx: object) => Promise<unknown>) => {
      const before = [...pending] as const;
      try { return await fn(db); }
      catch (error) {
        pending.clear();
        for (const [key, item] of before) pending.set(key, item);
        throw error;
      }
    },
  };
  t.mock.method(dbManager, 'getClient', async () => db);
  const app = express();
  app.use(express.json(), createDomainPortalRouter({ identityRepo, sessionService,
    institutionRepo: new FakeInstitutionRepository(), seasonService: new SeasonService(new FakeSeasonRepository()) }));
  app.use(errorHandlerMiddleware);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/individual/';
  const bearer = token(actor);
  const post = (action: string, data: object, session = bearer) => fetch(base + 'city-recognition/' + action, {
    method: 'POST', headers: { authorization: 'Bearer ' + session, 'content-type': 'application/json' }, body: JSON.stringify(data),
  });
  // A sheet containing only name and class uses the same persisted forwarding flow.
  const rows = [{ ...row, studentCode: '', school: '' }];
  assert.equal((await post('preview', { rows }, 'staff-off-nam')).status, 401);
  for (const role of ['SCHOOL_OFFICER', 'CITY_COMMITTEE', 'STUDENT'] as const) {
    assert.equal((await post('preview', { rows }, token(role))).status, 403);
  }
  assert.equal((await post('preview', { rows: [] })).status, 400);
  assert.equal((await post('confirm', { tokens: ['a', 'b'], confirmConflict: true })).status, 400);
  const preview = async () => {
    const res = await post('preview', { rows });
    assert.equal(res.status, 200);
    const { data } = await res.json();
    assert.deepEqual(data.candidates.map((c: { applicationId: string }) => c.applicationId), [id]);
    assert.equal(data.matches[0].selectedId, id);
    return data.candidates[0];
  };
  const confirm = async (value: string, confirmConflict = false, action = 'confirm') => {
    const res = await post(action, { tokens: [value], confirmConflict });
    assert.equal(res.status, 200);
    return (await res.json()).data[0].status;
  };
  const first = await preview();
  assert.equal(first.state, 'ready');
  assert.equal(audits.length, 0);
  assert.equal(await confirm(first.token + 'x'), 'skipped');
  portalState.studentApplications[id].supplementRequests = [
    { id: 'c', originatingReviewStage: 'CITY', message: 'Bổ sung', status: 'active', staffStatus: 'waiting_student' },
  ];
  assert.equal(await confirm(first.token), 'skipped');
  relational = [{
    applicationCode: id, schoolReviewUnitId: unit, seasonId: season.id,
    committeeDecisions: [], cityJudgments: [], supplementRequests: [{
      id: 'c', status: 'RESUBMITTED', requestReason: 'Bổ sung',
      responses: [{ id: 'return', respondedAt: '2026-12-20', explanationNote: 'Minh chứng mới' }],
    }],
  }];
  const response = (await preview()).requests[0];
  assert.equal(response.returned, true);
  assert.equal(response.latestResponse, 'Minh chứng mới');
  relational = [];
  const conflict = await preview();
  assert.equal(conflict.state, 'conflict');
  assert.equal(await confirm(conflict.token), 'skipped');
  failWrite = true;
  assert.equal(await confirm(conflict.token, true), 'error');
  assert.equal(portalState.studentApplications[id].supplementRequests[0].status, 'active');
  assert.equal(Boolean(portalState.individualStaffRecords[0].finalResultSummary), false);
  failWrite = false;
  assert.equal(await confirm(conflict.token, true), 'recognized');
  assert.equal(portalState.individualStaffRecords[0].reviewedCriteriaCount, 5);
  assert.equal(portalState.individualStaffRecords[0].finalResultSummary.isPublished, false);
  assert.deepEqual(portalState.studentApplications[id].pendingRevision.files, ['preserve']);
  assert.equal(await confirm(conflict.token, true), 'skipped');
  assert.equal(audits.length, 1);
  const stale = await fetch(base + 'applications/' + id + '/review-workspace', { method: 'PUT',
    headers: { authorization: 'Bearer ' + bearer, 'content-type': 'application/json' }, body: JSON.stringify({ workspace: { reviewStage: 'CITY' } }) });
  assert.equal(stale.status, 409);
  const undo = (key: string, reason: string) => post('undo', { tokens: [key], reason });
  const completed = await preview();
  assert.equal(completed.canUndo, true);
  assert.equal((await undo(completed.token, '  ')).status, 400);
  portalState.individualStaffRecords[0].finalResultSummary.isPublished = true;
  assert.equal((await (await undo(completed.token, 'Sai dòng')).json()).data[0].status, 'skipped');
  portalState.individualStaffRecords[0].finalResultSummary.isPublished = false;
  assert.equal((await (await undo(completed.token, 'Sai dòng')).json()).data[0].status, 'undone');
  assert.equal(portalState.studentApplications[id].supplementRequests[0].status, 'active');
  fixture();
  forwarded = false;
  assert.equal((await preview()).state, 'excluded');
  alreadySent = false;
  const waiting = await preview();
  assert.equal(waiting.state, 'waiting');
  assert.equal(await confirm(waiting.token), 'waiting');
  const getPending = async () => (await (await fetch(base + 'city-recognition/pending', {
    headers: { authorization: 'Bearer ' + bearer } })).json()).data.candidates;
  assert.equal((await getPending()).length, 1);
  assert.equal(await confirm((await getPending())[0].token, false, 'cancel'), 'cancelled');
  assert.equal((await getPending()).length, 0);
  assert.equal(await confirm((await preview()).token), 'waiting');
  forwarded = true;
  alreadySent = true;
  const { processPendingCityRecognitions } = await import('../../src/modules/domainPortal/cityRecognition.service');
  portalState.studentApplications[id].student.class = '24B';
  await processPendingCityRecognitions();
  assert.equal((await getPending())[0].state, 'protected');
  portalState.studentApplications[id].student.class = row.className;
  portalState.studentApplications[id].supplementRequests = [
    { id: 'ask', originatingReviewStage: 'CITY', status: 'active', staffStatus: 'waiting_student' },
  ];
  await processPendingCityRecognitions();
  assert.equal((await getPending())[0].state, 'conflict');
  portalState.studentApplications[id].supplementRequests = [];
  await processPendingCityRecognitions();
  await processPendingCityRecognitions();
  assert.equal(portalState.individualStaffRecords[0].finalResultSummary.outcome, 'recognized');
  assert.equal((await getPending())[0].canUndo, true);
  await undo((await getPending())[0].token, 'Đối chiếu lại');
  // A restart between the batch transaction and the school snapshot flush must not undo forwarding.
  const original = portalState.individualStaffRecords[0];
  const grades = [{ criterionId: 'ethics', status: 'reviewed' }];
  portalState.individualStaffRecords[0] = { ...original, currentReviewStage: 'SCHOOL',
    schoolReviewSummary: {}, workspaceState: { reviewStage: 'SCHOOL' }, criteriaReview: grades };
  portalState.studentApplications[id].reviewStage = 'SCHOOL';
  assert.equal(await confirm((await preview()).token), 'recognized');
  assert.equal((await (await undo((await getPending())[0].token, 'Đối chiếu lại')).json()).data[0].status, 'undone');
  assert.equal(portalState.individualStaffRecords[0].currentReviewStage, 'CITY');
  assert.equal(portalState.individualStaffRecords[0].reviewedCriteriaCount, 0);
  assert.deepEqual(portalState.individualStaffRecords[0].schoolReviewSummary.criteriaReviewSnapshot, grades);
  assert.equal(portalState.studentApplications[id].schoolPreliminaryStatus, 'forwarded_to_city');
});
