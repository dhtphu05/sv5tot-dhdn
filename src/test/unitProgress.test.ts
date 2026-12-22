import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { UnitProgressCounts, UnitProgressReport } from '@5tot/contracts';
import { loadUnitProgress } from '../features/unit-progress/unitProgressApi';
import { getUnitProgressView } from '../features/unit-progress/unitProgressView';
import { STAFF_DEMO_USERS } from '../staff/fixtures/staffDataset';
import { canAccessStaffRoute, getPathForStaffRoute, parseStaffUrlPath } from '../staff/permissions';

const counts = (overrides: Partial<UnitProgressCounts> = {}): UnitProgressCounts => ({
  drafts: 0,
  submitted: 0,
  schoolReviewing: 0,
  schoolReviewed: 0,
  readyToForward: 0,
  forwarded: 0,
  universityReceived: 0,
  universityProcessing: 0,
  decided: 0,
  recognized: 0,
  ...overrides,
});

const report: UnitProgressReport = {
  seasonId: 'season-1',
  seasonCode: '2026-2027',
  seasonName: 'Năm học 2026–2027',
  units: [
    {
      unitId: 'bk',
      unitName: 'Đơn vị Bách khoa',
      tracks: {
        INDIVIDUAL: counts({ submitted: 5, schoolReviewed: 4, readyToForward: 2, forwarded: 1, universityReceived: 1 }),
        COLLECTIVE: counts({ drafts: 2, submitted: 1, universityReceived: 1, decided: 1, recognized: 1 }),
        WHITE_BIRD: counts({ submitted: 3, universityReceived: 3, universityProcessing: 3 }),
      },
    },
    {
      unitId: 'nn',
      unitName: 'Đơn vị Ngoại ngữ',
      tracks: { INDIVIDUAL: counts(), COLLECTIVE: counts(), WHITE_BIRD: counts() },
    },
  ],
};

test('the dedicated staff route serves ĐHĐN roles without granting broader analytics', () => {
  const route = 'unit_progress';
  assert.equal(getPathForStaffRoute(route), '/staff/unit-progress');
  assert.deepEqual(parseStaffUrlPath('/staff/unit-progress'), { routeId: route });
  for (const role of ['CITY_OFFICER', 'CITY_MANAGER', 'CITY_COMMITTEE', 'ADMIN'] as const) {
    assert.equal(canAccessStaffRoute(STAFF_DEMO_USERS[role], route), true);
  }
  assert.equal(canAccessStaffRoute(STAFF_DEMO_USERS.SCHOOL_OFFICER, route), false);
  assert.equal(canAccessStaffRoute(STAFF_DEMO_USERS.CITY_OFFICER, 'analytics'), false);
});

test('unit totals and track filters keep school and university stages separate', () => {
  const all = getUnitProgressView(report.units, 'ALL');
  assert.equal(all.rows.length, 2);
  assert.deepEqual(all.rows[1].counts, counts());
  assert.deepEqual(all.totals, counts({
    drafts: 2, submitted: 9, schoolReviewed: 4, readyToForward: 2, forwarded: 1,
    universityReceived: 5, universityProcessing: 3, decided: 1, recognized: 1,
  }));
  assert.equal(all.rows[0].tracks.WHITE_BIRD.submitted, 3);
  const selected = getUnitProgressView(report.units, 'WHITE_BIRD');
  assert.deepEqual(selected.totals, report.units[0].tracks.WHITE_BIRD);
  assert.equal(selected.rows.length, 2);
});

test('the data loader makes one aggregate request to the staff endpoint', async (t) => {
  const mock = t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    assert.ok(url.endsWith('/api/v2/portal/staff/unit-progress'));
    assert.equal(options.method, 'GET');
    return Response.json({ success: true, data: report });
  });
  assert.deepEqual(await loadUnitProgress(), report);
  assert.equal(mock.mock.callCount(), 1);
});

test('the data loader rejects malformed counts instead of rendering false zeroes', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    success: true,
    data: { ...report, units: [{ ...report.units[0], tracks: {} }] },
  }));
  await assert.rejects(loadUnitProgress());
});
