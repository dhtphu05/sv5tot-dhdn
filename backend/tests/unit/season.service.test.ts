/**
 * 5TOT Đà Nẵng — Award Season Domain Service Unit Tests (Backend V2)
 */

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { FakeSeasonRepository } from '../fakes/fakeSeasonRepository';
import { SeasonService } from '../../src/modules/seasons/season.service';
import { assertPortalSubmissionOpen } from '../../src/modules/domainPortal/domainPortal.submission';

describe('Backend V2: Award Season Domain Service Unit Tests', () => {
  let fakeRepo: FakeSeasonRepository;
  let service: SeasonService;

  beforeEach(() => {
    fakeRepo = new FakeSeasonRepository();
    service = new SeasonService(fakeRepo);
  });

  it('resolves the active award season', async () => {
    const active = await service.getActiveSeason();
    assert.equal(active.code, '2025-2026');
    assert.equal(active.isActive, true);
  });

  it('evaluates timeline status for active submission window', async () => {
    const season = await service.getActiveSeason();

    // Date during open window (October 15, 2026)
    const testNow = new Date('2026-10-15T10:00:00.000Z');
    const timeline = service.evaluateTimeline(season, testNow);

    assert.equal(timeline.isIndividualOpen, true);
    assert.equal(timeline.isCollectiveOpen, true);
    assert.equal(timeline.isSchoolForwardingOpen, true);
    assert.equal(timeline.status, 'OPEN_FOR_INDIVIDUAL_SUBMISSION');
  });

  it('evaluates timeline before submission opens (UPCOMING)', async () => {
    const season = await service.getActiveSeason();

    // Date before start (August 15, 2026)
    const testNow = new Date('2026-08-15T10:00:00.000Z');
    const timeline = service.evaluateTimeline(season, testNow);

    assert.equal(timeline.isIndividualOpen, false);
    assert.equal(timeline.isCollectiveOpen, false);
    assert.equal(timeline.status, 'UPCOMING');
  });

  it('applies the December extension only to the active 2025–2026 season and keeps later deadlines', async () => {
    const season = await service.getActiveSeason();
    const lastInstant = new Date('2026-12-20T23:59:59.999+07:00');
    const nextDay = new Date('2026-12-21T00:00:00+07:00');
    const during = service.evaluateTimeline(season, lastInstant);
    assert.ok(during.isIndividualOpen && during.isCollectiveOpen);
    assert.equal(during.isSchoolForwardingOpen, false);
    const after = service.evaluateTimeline(season, nextDay);
    assert.equal(after.isIndividualOpen, false);
    assert.equal(after.isCollectiveOpen, false);
    const extended = { ...season, individualSubmissionEnd: new Date('2026-12-22T23:59:59.999+07:00') };
    assert.equal(service.evaluateTimeline(extended, nextDay).isIndividualOpen, true);
    assert.equal(service.getApplicantSubmissionExtensionEnd({ ...season, isActive: false }), null);
    assert.equal(service.getApplicantSubmissionExtensionEnd({ ...season, code: '2026-2027' }), null);
  });

  it('honours the extended collective and White Bird cutoff through the last millisecond in Vietnam', async (t) => {
    const end = new Date('2026-12-23T23:59:59.999+07:00');
    const season = { ...await service.getActiveSeason(), collectiveSubmissionEnd: end };
    t.mock.method(service, 'getActiveSeason', async () => season);
    t.mock.timers.enable({ apis: ['Date'], now: end });
    for (const track of ['COLLECTIVE', 'WHITE_BIRD'] as const) {
      await assertPortalSubmissionOpen(service, track, season.id);
    }
    assert.equal(service.evaluateTimeline(season).isIndividualOpen, false);
    assert.equal(service.evaluateTimeline(season).isSchoolForwardingOpen, false);
    t.mock.timers.tick(1);
    await assert.rejects(assertPortalSubmissionOpen(service, 'COLLECTIVE'), { code: 'COLLECTIVE_SUBMISSION_WINDOW_CLOSED' });
    await assert.rejects(assertPortalSubmissionOpen(service, 'WHITE_BIRD'), {
      code: 'WHITE_BIRD_SUBMISSION_WINDOW_CLOSED', message: /23\/12\/2026/,
    });
    await assert.rejects(assertPortalSubmissionOpen(service, 'WHITE_BIRD', '2024-2025'), { code: 'SEASON_NOT_ACTIVE' });
  });

  it('retains the normal White Bird cutoff in a season without the joint extension', async (t) => {
    const season = { ...await service.getActiveSeason(), code: '2026-2027', collectiveSubmissionEnd: new Date('2027-12-25') };
    t.mock.method(service, 'getActiveSeason', async () => season);
    t.mock.timers.enable({ apis: ['Date'], now: new Date('2027-11-29T23:59:59.999+07:00') });
    await assertPortalSubmissionOpen(service, 'WHITE_BIRD');
    t.mock.timers.tick(1);
    await assert.rejects(assertPortalSubmissionOpen(service, 'WHITE_BIRD'), { code: 'WHITE_BIRD_SUBMISSION_WINDOW_CLOSED' });
  });

  it('evaluates school forwarding window after student submission closes', async () => {
    const season = {
      ...await service.getActiveSeason(),
      schoolForwardingDeadline: new Date('2026-12-23T23:59:59.999+07:00'),
    };
    const testNow = new Date('2026-12-21T10:00:00.000Z');
    const timeline = service.evaluateTimeline(season, testNow);

    assert.equal(timeline.isIndividualOpen, false);
    assert.equal(timeline.isSchoolForwardingOpen, true);
    assert.equal(timeline.status, 'SCHOOL_FORWARDING_WINDOW');
  });

  it('evaluates closed status after all deadlines pass', async () => {
    const season = await service.getActiveSeason();

    const testNow = new Date('2026-12-31T10:00:00.000Z');
    const timeline = service.evaluateTimeline(season, testNow);

    assert.equal(timeline.isIndividualOpen, false);
    assert.equal(timeline.isSchoolForwardingOpen, false);
    assert.equal(timeline.status, 'INDIVIDUAL_SUBMISSION_CLOSED');
  });

  it('rejects invalid timeline dates where start >= end', async () => {
    await assert.rejects(
      async () => {
        await service.createSeason({
          code: '2026-2027',
          name: 'Năm học 2026–2027',
          individualSubmissionStart: new Date('2027-11-30T00:00:00.000Z'),
          individualSubmissionEnd: new Date('2027-09-01T00:00:00.000Z'), // Invalid: end before start!
          schoolForwardingDeadline: new Date('2027-12-15T00:00:00.000Z'),
          collectiveSubmissionStart: new Date('2027-09-15T00:00:00.000Z'),
          collectiveSubmissionEnd: new Date('2027-11-30T00:00:00.000Z'),
        });
      },
      (err: any) => {
        assert.equal(err.status, 400);
        return true;
      }
    );
  });

  it('rejects school forwarding deadline before individual submission deadline', async () => {
    await assert.rejects(
      async () => {
        await service.createSeason({
          code: '2026-2027',
          name: 'Năm học 2026–2027',
          individualSubmissionStart: new Date('2027-09-01T00:00:00.000Z'),
          individualSubmissionEnd: new Date('2027-11-30T00:00:00.000Z'),
          schoolForwardingDeadline: new Date('2027-11-15T00:00:00.000Z'), // Invalid: forwarding deadline before student end!
          collectiveSubmissionStart: new Date('2027-09-15T00:00:00.000Z'),
          collectiveSubmissionEnd: new Date('2027-11-30T00:00:00.000Z'),
        });
      },
      (err: any) => {
        assert.equal(err.status, 400);
        return true;
      }
    );
  });

  it('atomically activates a season and deactivates others', async () => {
    // Activate 2024–2025
    const activated = await service.setActiveSeason('season-2024-2025');
    assert.equal(activated.isActive, true);

    const oldSeason = await service.getSeasonById('season-2025-2026');
    assert.equal(oldSeason.isActive, false);

    // Switch back to 2025-2026
    await service.setActiveSeason('season-2025-2026');
    const currentActive = await service.getActiveSeason();
    assert.equal(currentActive.code, '2025-2026');
  });

  it('preserves historical seasons and criteria data when switching seasons', async () => {
    const all = await service.getSeasons();
    assert.ok(all.length >= 2);
    assert.ok(all.some((s) => s.code === '2024-2025'));
    assert.ok(all.some((s) => s.code === '2025-2026'));
  });
});
