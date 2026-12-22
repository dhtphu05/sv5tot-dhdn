import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { RecognitionCandidate, RecognitionPreview } from '@5tot/contracts/cityRecognition';
import { recognitionApi, recognitionRows, searchCandidates } from '../staff/cityRecognition';
import { RecognitionDecision, RecognitionSelection } from '../staff/CityRecognitionDialog';
import { INITIAL_STAFF_APPLICATIONS, STAFF_DEMO_USERS } from '../staff/fixtures/staffDataset';
import { buildIndividualApplicationTableColumns } from '../widgets/staff-backoffice/staffTableColumns';
import { resetExecutionModeOverride, setExecutionMode } from '../shared/config/executionMode';
import { StaffApplicationQueueRouteView, type StaffApplicationQueueRouteViewProps } from '../widgets/staff-backoffice/StaffQueueAndUtilityViews';

const row = { fullName: 'Đặng Thị Ví Dụ', className: '25A', studentCode: '', school: 'Trường Mẫu' };
const candidate = (applicationId: string, state: RecognitionCandidate['state'], pending = false): RecognitionCandidate => ({
  ...row, applicationId, studentCode: 'SV-' + applicationId, token: 'grant-' + applicationId,
  pending, state, reasons: [], requests: [],
});
const preview: RecognitionPreview = {
  season: '2025-2026',
  candidates: [
    candidate('a', 'ready'), candidate('b', 'waiting'), candidate('c', 'conflict'),
    candidate('d', 'already'), candidate('e', 'excluded'), candidate('f', 'protected'),
    candidate('g', 'waiting', true), candidate('h', 'ready', true),
  ],
  matches: [
    ...'abcdefgh'.split('').map(selectedId => ({ selectedId, candidateIds: [selectedId] })),
    { candidateIds: ['a', 'b'], reason: 'Trùng tên' }, { candidateIds: [] },
  ],
};
const rows = preview.matches.map(() => row);

test('chỉ cán bộ ĐHĐN trên cổng thật thấy đối chiếu cạnh Xuất Excel trong hồ sơ cá nhân', () => {
  const render = (overrides: Partial<StaffApplicationQueueRouteViewProps> = {}) => renderToStaticMarkup(createElement(
    StaffApplicationQueueRouteView, {
      currentUser: STAFF_DEMO_USERS.CITY_OFFICER, activeRouteId: 'applications', isOfficer: true, applications: [],
      officerAssignedApps: [], institutions: [], searchQuery: '', statusFilter: 'all', institutionFilter: 'all',
      applicationTypeFilter: 'all', applicationTableColumns: [], collectiveTableColumns: [], ...overrides,
    } as StaffApplicationQueueRouteViewProps,
  ));
  const accepted = {
    ...INITIAL_STAFF_APPLICATIONS[0],
    applicationId: 'APP-TEST-ACCEPTED', workflowStatus: 'ready_for_finalization' as const,
    currentReviewStage: 'CITY' as const,
    finalResultSummary: { outcome: 'recognized' as const, isPublished: false },
    reviewedCriteriaCount: 5, criteriaReview: INITIAL_STAFF_APPLICATIONS[0].criteriaReview.map(item =>
      ({ ...item, status: 'reviewed' as const, noteSummary: 'Đạt yêu cầu tiêu chí' })),
  };
  const queue = (statusFilter: string) => render({
    applications: [accepted], statusFilter,
    applicationTableColumns: buildIndividualApplicationTableColumns({ isManager: false, onOpenApplicationReview: () => {} }),
  });
  setExecutionMode('DEMO');
  try {
    assert.doesNotMatch(render(), /Đối chiếu danh sách/);
    setExecutionMode('BACKEND');
    assert.match(render(), /Đối chiếu danh sách/);
    assert.match(queue('review_completed'), /5\/5 tiêu chí Đạt/);
    assert.doesNotMatch(queue('active_queue'), /APP-TEST-ACCEPTED/);
    assert.match(render({ applicationTypeFilter: 'individual' }), /Đối chiếu danh sách/);
    assert.doesNotMatch(render({ activeRouteId: 'attention' }), /Đối chiếu danh sách/);
    assert.doesNotMatch(render({ activeRouteId: 'supplements' }), /Đối chiếu danh sách/);
    assert.doesNotMatch(render({ applicationTypeFilter: 'collective' }), /Đối chiếu danh sách/);
    assert.doesNotMatch(render({ currentUser: STAFF_DEMO_USERS.CITY_MANAGER, isOfficer: false }), /Đối chiếu danh sách/);
  } finally {
    resetExecutionModeOverride();
  }
});

test('preselect only eligible unique matches; never infer from suggested or absent names', () => {
  const list = recognitionRows(preview, rows, {}, []);
  assert.deepEqual(list.filter(item => item.bulk).map(item => item.candidate?.applicationId), ['a', 'b']);
  assert.equal(list[8].candidate, undefined);
  assert.equal(list[9].candidate, undefined);
  assert.equal(list[2].conflict, true);
  assert.equal(list[6].bulk, false);
  assert.equal(list[7].bulk, false);
  assert.deepEqual(list.filter(item => item.manual).map(item => item.index), [8]);
  assert.deepEqual(list.filter(item => item.ignored).map(item => item.index), [9]);
});

test('keeps select all and deselect all visible with an eligible count in every selection state', () => {
  for (const [selected, total] of [[0, 0], [0, 2], [1, 2], [2, 2], [165, 172]]) {
    const html = renderToStaticMarkup(createElement(RecognitionSelection, { selected, total, onChange: () => {} }));
    const buttons = html.match(/<button\b[^>]*>.*?<\/button>/g) || [];
    assert.equal(buttons.length, 2);
    assert.match(buttons[0], />Chọn tất cả</);
    assert.match(buttons[1], />Bỏ chọn tất cả</);
    assert.equal(buttons[0].includes('disabled=""'), selected === total);
    assert.equal(buttons[1].includes('disabled=""'), selected === 0);
    assert.ok(html.includes('Đã chọn ' + selected + '/' + total));
  }
});

test('groups missing and repeated rows apart from ambiguous rows and respects explicit skips', () => {
  const input = { ...preview, matches: [...preview.matches, { candidateIds: [], reason: 'Trùng dòng' }] };
  const list = recognitionRows(input, [...rows, row], { 8: '' }, []);
  assert.deepEqual(list.filter(item => item.ignored).map(item => item.index), [8, 9, 10]);
  assert.equal(list.filter(item => item.manual).length, 0);
  const fixed = recognitionRows(input, [...rows, row], { 0: '', 9: 'a' }, []);
  assert.ok(fixed[9].bulk && !fixed[9].ignored);
  assert.deepEqual(fixed.filter(item => item.manual).map(item => item.index), [8]);
});

test('highlights auto-linked warning names before confirmation, clearing the warning after manual selection', () => {
  const warning = 'Lớp khác danh sách.';
  const input = { ...preview, matches: [{ suggestedId: 'b', candidateIds: ['b'], warning }] };
  const [linked] = recognitionRows(input, [row], {}, []);
  assert.ok(linked.bulk && !linked.manual && !linked.ignored);
  assert.equal(linked.candidate?.warning, warning);
  const html = renderToStaticMarkup(createElement(RecognitionDecision, {
    action: 'confirm', candidates: [candidate('a', 'ready'), linked.candidate!],
  }));
  assert.ok(html.includes(warning));
  assert.ok(html.indexOf(warning) < html.indexOf('SV-a'));
  assert.ok(html.indexOf('SV-b') < html.indexOf(warning));
  const [repicked] = recognitionRows(input, [row], { 0: 'b' }, []);
  assert.equal(repicked.candidate?.warning, undefined);
  assert.equal(repicked.candidate?.applicationId, 'b');
});

test('manual match blocks both occurrences of duplicate, then allows a unique verified candidate', () => {
  const duplicate = recognitionRows(preview, rows, { 8: 'a' }, []);
  assert.ok(!duplicate[0].bulk && duplicate[0].duplicate && !duplicate[8].bulk && duplicate[8].duplicate);
  assert.ok(duplicate[0].ignored && duplicate[8].ignored && !duplicate[8].manual);
  const resolved = recognitionRows(preview, rows, { 0: '', 8: 'a', 9: 'not-a-real-id' }, []);
  assert.ok(!resolved[0].bulk && resolved[8].bulk && !resolved[9].bulk);
  assert.equal(searchCandidates(preview.candidates, 'dang thi', ['b'])[0].applicationId, 'b');
  assert.deepEqual(searchCandidates(preview.candidates, 'sv-f', []).map(c => c.applicationId), ['f']);
  assert.deepEqual(searchCandidates(preview.candidates, 'unknown', []), []);
});

test('old tokens do not get reused after success, failure or conflict, pending records support retry', () => {
  const resolved = recognitionRows(preview, rows, {}, [
    { applicationId: 'a', status: 'recognized', message: 'Đạt' },
    { applicationId: 'b', status: 'skipped', message: 'Kiểm tra lại' },
    { applicationId: 'c', status: 'error', message: 'Thử lại' },
  ]);
  assert.ok(!resolved[0].bulk && !resolved[1].bulk && !resolved[2].conflict);
  const pending = recognitionRows({ ...preview, matches: [], candidates: preview.candidates.filter(c => c.pending) }, null, {}, []);
  assert.deepEqual(pending.map(r => r.candidate?.applicationId), ['g', 'h']);
  assert.ok(!pending[0].bulk && pending[1].bulk);
});

test('separate decision spells out request closure, awaiting student and latest reply', () => {
  const target = { ...candidate('c', 'conflict'), reasons: ['Một tiêu chí chưa đạt'], requests: [
    { id: 'one', message: 'Sửa tên', returned: false, latestResponse: '' },
    { id: 'two', message: 'Tải lại', returned: true, latestResponse: 'Phản hồi mới nhất <script>' },
  ] };
  const html = renderToStaticMarkup(createElement(RecognitionDecision, { candidates: [target], action: 'conflict' }));
  assert.match(html, /Một tiêu chí chưa đạt/);
  assert.match(html, /Chờ sinh viên/);
  assert.match(html, /Sinh viên đã gửi/);
  assert.match(html, /Phản hồi mới nhất &lt;script&gt;/);
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /kết thúc/);
  assert.match(renderToStaticMarkup(createElement(RecognitionDecision, {
    candidates: [candidate('a', 'ready'), candidate('b', 'waiting')], action: 'confirm',
  })), /chuyển chính thức/);
  assert.match(renderToStaticMarkup(createElement(RecognitionDecision, {
    candidates: [candidate('b', 'waiting', true)], action: 'cancel',
  })), /hủy chờ/i);
});

test('recognition sends preview rows, signed selections, individual overrides and cancellations independently', async t => {
  const calls: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push([url.split('/').pop(), init.method, init.body ? JSON.parse(String(init.body)) : undefined]);
    return Response.json({ success: true, data: ['pending','preview'].includes(url.split('/').pop()!) ?
      preview : JSON.parse(String(init.body)).tokens.map((token: string) => ({applicationId: token.slice(6)})) });
  });
  assert.deepEqual(await recognitionApi.pending(), preview);
  await recognitionApi.preview([row]);
  await recognitionApi.decide('confirm', [candidate('a', 'ready'), candidate('b', 'waiting')]);
  await recognitionApi.decide('conflict', [candidate('c', 'conflict')]);
  await recognitionApi.decide('cancel', [candidate('b', 'waiting', true)]);
  assert.deepEqual(calls, [
    ['pending', 'GET', undefined], ['preview', 'POST', { rows: [row] }],
    ['confirm', 'POST', { tokens: ['grant-a', 'grant-b'] }],
    ['confirm', 'POST', { tokens: ['grant-c'], confirmConflict: true }],
    ['cancel', 'POST', { tokens: ['grant-b'] }],
  ]);
});

test('withdraw a single eligible result via a separate endpoint with an explicit reason', async t => {
  const target = { ...candidate('d', 'already'), canUndo: true };
  const html = renderToStaticMarkup(createElement(RecognitionDecision, { candidates: [target], action: 'undo' }));
  assert.match(html, /khôi phục/i);
  assert.match(html, /mở lại/i);
  assert.match(html, /minh chứng/i);
  const calls: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push([url.split('/').pop(), init.method, JSON.parse(String(init.body))]);
    return Response.json({ success: true, data: [{ applicationId: 'd', status: 'undone' }] });
  });
  await recognitionApi.decide('undo', [target], '  Đính chính  ');
  assert.deepEqual(calls, [['undo', 'POST', { tokens: ['grant-d'], reason: 'Đính chính' }]]);
});

test('bulk confirmation saves progress in bounded groups and stops when a later request fails', async t => {
  const calls: string[][] = [];
  const saved: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const tokens = JSON.parse(String(init.body)).tokens as string[];
    calls.push(tokens);
    if (calls.length === 2) throw new Error('unavailable');
    return Response.json({ success: true, data: tokens.map(token => ({ applicationId: token.slice(6), status: 'recognized' })) });
  });
  const candidates = Array.from({ length: 22 }, (_, i) => candidate(String(i), 'ready'));
  await assert.rejects(recognitionApi.decide('confirm', candidates, '', updates => {
    saved.push(...updates.map(r => r.applicationId));
  }));
  assert.deepEqual(calls.map(batch => batch.length), [10, 10]);
  assert.deepEqual(saved, candidates.slice(0, 10).map(c => c.applicationId));
});
