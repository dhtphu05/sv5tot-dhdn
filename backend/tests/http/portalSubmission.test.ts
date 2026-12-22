import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { createApp } from '../../src/app/createApp';
import { portalState } from '../../src/modules/domainPortal/domainPortal.state';
import { FakeIdentityRepository } from '../fakes/fakeIdentityRepository';
import { FakeSeasonRepository } from '../fakes/fakeSeasonRepository';

test('the portal blocks late submissions for all three dossier types and keeps each draft', async (t) => {
  const seasonRepo = new FakeSeasonRepository();
  const now = Date.now();
  const season = await seasonRepo.create({
    code: '2019-2020', name: 'Mùa xét kiểm thử', isActive: false,
    individualSubmissionStart: new Date(now - 20_000),
    individualSubmissionEnd: new Date(now - 10_000),
    schoolForwardingDeadline: new Date(now + 10_000),
    collectiveSubmissionStart: new Date(now - 20_000),
    collectiveSubmissionEnd: new Date(now - 10_000),
  });
  await seasonRepo.setActive(season.id);
  const student = { id: 'test-portal-student', email: 'student@example.invalid', fullName: 'Sinh viên kiểm thử', role: 'STUDENT' as const, roleLabel: 'Sinh viên', studentCode: 'TEST-P01' };
  const preparer = { id: 'test-portal-preparer', email: 'preparer@example.invalid', fullName: 'Đại diện kiểm thử', role: 'COLLECTIVE_PREPARER' as const, roleLabel: 'Đại diện' };
  portalState.sessions.set(student.id, { authenticated: true, mode: 'BACKEND', token: student.id, accountType: 'STUDENT', user: student });
  portalState.sessions.set(preparer.id, { authenticated: true, mode: 'BACKEND', token: preparer.id, accountType: 'COLLECTIVE_PREPARER', user: preparer });
  const individualDraft = { applicationId: 'APP-2020-DN-TEST-P01', seasonId: season.id, status: 'draft', schoolPreliminaryStatus: 'school_not_submitted', student: { studentId: student.studentCode, email: student.email }, criteria: [] };
  const collectiveDraft = { id: 'COL-TEST-P01', seasonId: season.id, status: 'draft', collectiveName: 'Chi hội kiểm thử', institutionName: 'Đại học Đà Nẵng', preparedByUserEmail: preparer.email };
  const whiteBirdDraft = { id: 'CCT-TEST-P01', seasonId: season.id, status: 'draft', category: 'UOM_MAM', preparedByUserEmail: student.email };
  portalState.studentApplications[individualDraft.applicationId] = individualDraft;
  portalState.collectiveApplications.push(collectiveDraft);
  portalState.whiteBirdApplications.push(whiteBirdDraft);
  const server = createApp({ identityRepo: new FakeIdentityRepository(), seasonRepo }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    delete portalState.studentApplications[individualDraft.applicationId];
    portalState.collectiveApplications = portalState.collectiveApplications.filter((app) => app.id !== collectiveDraft.id);
    portalState.whiteBirdApplications = portalState.whiteBirdApplications.filter((app) => app.id !== whiteBirdDraft.id);
    portalState.sessions.delete(student.id);
    portalState.sessions.delete(preparer.id);
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v2/portal`;
  const send = async (path: string, method: string, token: string, body: object) => {
    const response = await fetch(base + path, {
      method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
    const payload = await response.json() as { code?: string };
    return { status: response.status, code: payload.code };
  };
  const attempts = await Promise.all([
    send(`/individual/applications/${individualDraft.applicationId}/submit`, 'POST', student.id, { application: individualDraft }),
    send(`/collective/applications/${collectiveDraft.id}`, 'PUT', preparer.id, { application: { ...collectiveDraft, status: 'city_unassigned' }, submission: true }),
    send(`/white-bird/applications/${whiteBirdDraft.id}`, 'PUT', student.id, { application: { ...whiteBirdDraft, status: 'submitted' }, submission: true }),
  ]);
  assert.deepEqual(attempts, [
    { status: 400, code: 'INDIVIDUAL_SUBMISSION_WINDOW_CLOSED' },
    { status: 400, code: 'COLLECTIVE_SUBMISSION_WINDOW_CLOSED' },
    { status: 400, code: 'WHITE_BIRD_SUBMISSION_WINDOW_CLOSED' },
  ]);
  assert.equal(portalState.studentApplications[individualDraft.applicationId].status, 'draft');
  assert.equal(portalState.collectiveApplications.find((app) => app.id === collectiveDraft.id)?.status, 'draft');
  assert.equal(portalState.whiteBirdApplications.find((app) => app.id === whiteBirdDraft.id)?.status, 'draft');
});
