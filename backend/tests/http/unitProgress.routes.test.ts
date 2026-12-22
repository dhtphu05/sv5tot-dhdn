import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { it } from 'node:test';
import express from 'express';
import { createDomainPortalRouter } from '../../src/modules/domainPortal/domainPortal.routes';
import { portalState } from '../../src/modules/domainPortal/domainPortal.state';
import { SeasonService } from '../../src/modules/seasons/season.service';
import { SessionService } from '../../src/modules/sessions/session.service';
import { errorHandlerMiddleware } from '../../src/shared/errors/errorHandler';
import { FakeIdentityRepository } from '../fakes/fakeIdentityRepository';
import { FakeInstitutionRepository } from '../fakes/fakeInstitutionRepository';
import { FakeSeasonRepository } from '../fakes/fakeSeasonRepository';
import { FakeSessionRepository } from '../fakes/fakeSessionRepository';
import type { SystemRoleCode } from '../../src/modules/identity/identity.types';

it('counts active season progression by training institution from authenticated staff only', async (t) => {
  const current = 'season-2025-2026';
  const old = 'season-2024-2025';
  const createStudent = (id: string, status: string, schoolPreliminaryStatus: string, extra: object = {}) => ({
    applicationId: id, status, schoolPreliminaryStatus, schoolReviewUnitId: 'unit-due',
    applicantProfileSnapshot: { institutionId: 'DUT', fullName: 'Private dashboard fixture name' },
    seasonId: current, ...extra,
  });
  portalState.studentApplications = {
    draft: createStudent('draft', 'draft', 'school_not_submitted'),
    review: createStudent('review', 'under_review', 'SCHOOL_IN_REVIEW'),
    ready: createStudent('ready', 'under_review', 'recommended_forwarding'),
    rejected: createStudent('rejected', 'not_recognized', 'not_recommended', { reviewStage: 'COMPLETED' }),
    sent: createStudent('sent', 'under_review', 'recommended_forwarding'),
    published: createStudent('published', 'recognized', 'forwarded_to_city'),
    unknown: createStudent('unknown', 'under_review', 'pending_intake', { applicantProfileSnapshot: undefined }),
    old: createStudent('old', 'under_review', 'forwarded_to_city', { seasonId: old }),
    'APP-2026-DN-LEGACY': createStudent('APP-2026-DN-LEGACY', 'draft', 'school_not_submitted', { seasonId: undefined }),
    'unknown-season': createStudent('unknown-season', 'under_review', 'forwarded_to_city', { seasonId: undefined }),
    'individual-code': createStudent('individual-code', 'under_review', 'recommended_forwarding'),
    active: createStudent('active', 'draft', 'school_not_submitted', { applicantUserId: 'returning-applicant' }),
    history: createStudent('history', 'recognized', 'forwarded_to_city', { seasonId: old, applicantUserId: 'returning-applicant' }),
    'APP-2025-DN-LEGACY': createStudent('APP-2025-DN-LEGACY', 'under_review', 'forwarded_to_city', { seasonId: undefined, applicantUserId: 'returning-applicant' }),
    'undated-alias': createStudent('undated-alias', 'under_review', 'forwarded_to_city', { seasonId: undefined, applicantUserId: 'returning-applicant' }),
    'stale-draft': createStudent('stale-draft', 'draft', 'school_not_submitted', { reviewStage: 'SCHOOL' }),
    'school-supplement': createStudent('school-supplement', 'under_review', 'recommended_forwarding'),
  };
  portalState.individualStaffRecords = [
    { applicationId: 'draft', status: 'under_review', schoolPreliminaryStatus: 'pending_intake', institution: { id: 'inst-dut' } },
    { applicationId: 'published', finalResultSummary: { isPublished: true, outcome: 'recognized' } },
    { applicationId: 'ready', finalResultSummary: { isPublished: false, outcome: 'recognized' } },
    { applicationId: 'school-supplement', supplementSummary: { activeStatus: 'student_returned' } },
  ];
  portalState.collectiveApplications = [
    { id: 'c-1', institutionId: 'inst-ufls', academicYear: '2025–2026', status: 'city_under_review' },
    { id: 'c-2', institutionId: 'UFL', seasonId: current, status: 'published', committeeOutcome: 'not_recognized' },
    { id: 'c-2', institutionId: 'UFL', seasonId: current, status: 'published', committeeOutcome: 'not_recognized' },
    { id: 'c-3', institutionId: 'UFL', seasonId: current, status: 'submitted_for_unit_confirmation' },
    { id: 'c-draft', institutionId: 'UFL', seasonId: current, status: 'draft' },
  ];
  portalState.whiteBirdApplications = [
    { id: 'w-1', institutionId: 'DUT', academicYear: '2025 – 2026', status: 'recognized' },
    { id: 'w-2', institutionId: 'DUT', seasonId: old, status: 'submitted' },
    { id: 'w-3', institutionName: 'Đơn vị kiểm thử – Đại học Đà Nẵng', seasonId: current, status: 'submitted' },
  ];

  const identityRepo = new FakeIdentityRepository();
  const institutionRepo = new FakeInstitutionRepository();
  const newMember = await institutionRepo.create({
    code: 'TEST-UNIT', officialName: 'Đơn vị kiểm thử - Đại học Đà Nẵng', shortName: 'Đơn vị kiểm thử',
    group: 'UD_MEMBER_UNIVERSITY', isActive: true,
  });
  const sessionService = new SessionService(new FakeSessionRepository(), identityRepo);
  const token = (role: SystemRoleCode) => {
    const user = { id: 'fixture-' + role, email: 'private@example.test', fullName: 'Fixture', role, roleLabel: role };
    const value = sessionService.signAccessToken({
      sub: user.id, email: user.email, fullName: user.fullName,
      activeRole: role, roles: [role], tokenFamilyId: 'unit-progress-test', institutionId: null,
      schoolReviewUnitId: null, sessionId: 'unit-progress-test-' + role,
    });
    portalState.sessions.set(value, { authenticated: true, mode: 'BACKEND', token: value, accountType: 'STAFF', user });
    return value;
  };
  const app = express();
  app.use('/api/v2/portal', createDomainPortalRouter({
    identityRepo,
    sessionService,
    institutionRepo,
    seasonService: new SeasonService(new FakeSeasonRepository()),
    readUnitProgressRelational: async (seasonId: string) => {
      assert.equal(seasonId, current);
      return {
        individual: [{
          id: 'relational-id', applicationCode: 'individual-code', institutionId: 'inst-dut',
          applicantUserId: 'applicant-id', currentReviewStage: 'CITY_REVIEW',
          schoolPreliminaryStatus: 'FORWARDED_TO_CITY', cityWorkflowStatus: 'CITY_ASSIGNED',
          submittedToSchoolAt: new Date(), schoolForwardedAt: new Date(), finalResult: null, openSupplementCount: 0,
        }, {
          id: 'active-draft-id', applicationCode: 'active', institutionId: 'inst-dut', applicantUserId: 'returning-applicant',
          currentReviewStage: 'STUDENT_DRAFT', schoolPreliminaryStatus: 'NOT_SUBMITTED', cityWorkflowStatus: 'NOT_AT_CITY',
          submittedToSchoolAt: null, schoolForwardedAt: null, finalResult: null, openSupplementCount: 0,
        }, {
          id: 'stale-draft-id', applicationCode: 'stale-draft', institutionId: 'inst-dut', applicantUserId: 'submitted-applicant',
          currentReviewStage: 'CITY_REVIEW', schoolPreliminaryStatus: 'ELIGIBLE_FOR_CITY', cityWorkflowStatus: 'CITY_ASSIGNED',
          submittedToSchoolAt: new Date(), schoolForwardedAt: null, finalResult: null, openSupplementCount: 0,
        }, {
          id: 'blocked-relational-id', applicationCode: 'blocked-relational', institutionId: 'inst-dut', applicantUserId: 'blocked-applicant',
          currentReviewStage: 'SCHOOL_PRELIMINARY', schoolPreliminaryStatus: 'ELIGIBLE_FOR_CITY', cityWorkflowStatus: 'NOT_AT_CITY',
          submittedToSchoolAt: new Date(), schoolForwardedAt: null, finalResult: null, openSupplementCount: 1,
        }],
        collective: [{
          id: 'c-draft-id', applicationCode: 'c-draft', institutionId: 'inst-ufl', workflowStatus: 'CITY_UNASSIGNED',
          submittedToCityAt: new Date(), finalResult: null,
        }],
        confirmedApplicationIds: new Set(['sent', 'relational-id', 'APP-2026-DN-ORPHANED']),
      };
    },
  }));
  app.use(errorHandlerMiddleware);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v2/portal/staff/unit-progress`;
  const get = (bearer?: string) => fetch(url, bearer ? { headers: { Authorization: 'Bearer ' + bearer } } : {});
  const response = await get(token('CITY_OFFICER'));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  const body = await response.text();
  assert.doesNotMatch(body, /Private dashboard fixture name|individual-code|private@example.test/);
  const { data } = JSON.parse(body);
  assert.equal(data.seasonId, current);
  const rows = new Map<string, any>(data.units.map((row: any) => [row.unitId, row]));
  assert.deepEqual(rows.get('inst-dut').tracks.INDIVIDUAL, {
    drafts: 3, submitted: 9, schoolReviewing: 1, schoolReviewed: 8, readyToForward: 1,
    forwarded: 3, universityReceived: 4, universityProcessing: 3, decided: 1, recognized: 1,
  });
  assert.deepEqual(rows.get('inst-ufl').tracks.COLLECTIVE, {
    drafts: 0, submitted: 4, schoolReviewing: 0, schoolReviewed: 0, readyToForward: 0,
    forwarded: 0, universityReceived: 3, universityProcessing: 2, decided: 1, recognized: 0,
  });
  assert.equal(rows.get('inst-dut').tracks.WHITE_BIRD.recognized, 1);
  assert.equal(rows.get(newMember.id).tracks.WHITE_BIRD.submitted, 1);
  assert.equal(rows.get('inst-due').tracks.INDIVIDUAL.submitted, 0);
  assert.equal(rows.get('unknown').tracks.INDIVIDUAL.submitted, 1);
  assert.equal((await get()).status, 401);
  assert.equal((await get(token('SCHOOL_OFFICER'))).status, 403);
  assert.equal((await get(token('STUDENT'))).status, 403);
  assert.equal((await get('not-a-signed-staff-token')).status, 401);
  for (const role of ['CITY_MANAGER', 'CITY_COMMITTEE', 'ADMIN'] as const) {
    assert.equal((await get(token(role))).status, 200);
  }
});
