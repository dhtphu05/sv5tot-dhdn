import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import * as store from '../components/white-bird/whiteBirdStore.js';
import type { WhiteBirdApplication } from '../components/white-bird/whiteBirdTypes.js';
import { resetExecutionModeOverride, setExecutionMode } from '../shared/config/executionMode.js';

const submit = store.submitWhiteBirdApplicationConfirmed;

const nominee = { fullName: 'Sinh viên thử nghiệm', studentCode: 'SV001' };
setExecutionMode('DEMO');
const template = store.createWhiteBirdApplication({
  category: 'UOM_MAM', nomineeType: 'INDIVIDUAL', nomineeName: nominee.fullName,
  studentId: nominee.studentCode, institutionName: 'Trường Đại học Bách khoa – ĐHĐN',
});
resetExecutionModeOverride();

function evidence(id: string) {
  return { id, name: id + '.pdf', size: '1 MB', uploadedAt: '01/11/2026',
    status: 'ready' as const, fileType: 'pdf' as const, url: '/evidence/' + id };
}

function sample(id: string): WhiteBirdApplication {
  const { wb01, wb02, wb03 } = template.requirements;
  return {
    ...template, id,
    requirements: {
      wb01: { ...wb01, endorsementSummary: 'Văn bản', evidenceFiles: [evidence('ev-1')] },
      wb02: { ...wb02, solutionAndExecution: 'Nội dung', impactAndResults: 'Kết quả',
        commitmentConfirmed: true, evidenceFiles: [evidence('ev-2')] },
      wb03,
    },
  };
}

type Body = { application: WhiteBirdApplication; submission?: boolean };
const ok = (data: unknown) => Response.json({ success: true, data });
const current = (id: string) => store.getAllWhiteBirdApplications().find((app) => app.id === id);
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

async function load(t: TestContext, draft: WhiteBirdApplication, put: (body: Body) => Response | Promise<Response>) {
  setExecutionMode('BACKEND');
  t.after(() => resetExecutionModeOverride());
  t.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) =>
    options.method === 'PUT' ? put(JSON.parse(String(options.body))) : ok([draft]));
  await store.hydrateWhiteBirdStore();
}

test('submission rejected by the API leaves the draft and files intact for a retry', async (t) => {
  const draft = sample('CCT-retry');
  const requests: Body[] = [];
  await load(t, draft, (body) => {
    requests.push(body);
    return requests.length === 1
      ? Response.json({ success: false, code: 'SUBMISSION_IN_PROGRESS', detail: 'Hồ sơ đang được lưu.' }, { status: 409 })
      : ok({ ...body.application, submittedAt: '2026-12-23T12:30:00Z' });
  });
  const result = await submit(draft.id);
  assert.equal(result.success, false);
  assert.match(result.error ?? '', /Hồ sơ đang được lưu/);
  assert.deepEqual(current(draft.id), draft);
  assert.equal((await submit(draft.id)).success, true);
  assert.equal(current(draft.id)?.submittedAt, '2026-12-23T12:30:00Z');
  assert.deepEqual(requests.map((req) => req.submission), [true, true]);
});

test('no submitted status before the API confirms the write', async (t) => {
  const draft = sample('CCT-delay');
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  await load(t, draft, async (body) => {
    await pending;
    return ok(body.application);
  });
  const result = submit(draft.id);
  await flush();
  const status = current(draft.id)?.status;
  release();
  assert.equal((await result).success, true);
  assert.equal(status, 'draft');
  assert.equal(current(draft.id)?.status, 'submitted');
});

test('rejects mismatched receipt and missing submission timestamp', async (t) => {
  const draft = sample('CCT-bad');
  const invalid = [{ id: 'CCT-other' }, { status: 'draft' }, { submittedAt: null }];
  await load(t, draft, ({ application }) => ok({ ...application, ...invalid.shift() }));
  for (let i = 0; i < 3; ++i) {
    assert.equal((await submit(draft.id)).success, false);
    assert.deepEqual(current(draft.id), draft);
  }
});

test('unchanged institution does not trigger another autosave', async (t) => {
  const draft = sample('CCT-profile');
  let puts = 0;
  await load(t, draft, ({ application }) => { ++puts; return ok(application); });
  store.syncApplicationWithProfile(draft.id, { ...nominee, institutionName: draft.institutionName } as Parameters<typeof store.syncApplicationWithProfile>[1]);
  await flush();
  assert.equal(puts, 0);
});

test('autosave and submit are serialized, duplicate submits cannot race', async (t) => {
  const draft = sample('CCT-order');
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const requests: Body[] = [];
  await load(t, draft, async (body) => {
    requests.push(body);
    if (!body.submission) await pending;
    return ok(body.application);
  });
  store.updateWhiteBirdWB01(draft.id, { endorsementSummary: 'Thay đổi' });
  await flush();
  store.updateWhiteBirdWB01(draft.id, { endorsementSummary: 'Bản mới' });
  const result = submit(draft.id);
  const duplicate = submit(draft.id);
  await flush();
  const inFlight = requests.length;
  release();
  assert.equal((await result).success, true);
  await duplicate;
  assert.equal(inFlight, 1);
  assert.equal(requests.filter((body) => body.submission).length, 1);
  assert.equal(requests.at(-1)?.application.requirements.wb01.endorsementSummary, 'Bản mới');
  assert.equal(current(draft.id)?.status, 'submitted');
});

test('a failed draft save survives a refresh and submits with latest files', async (t) => {
  const draft = sample('CCT-save');
  await load(t, draft, (body) => body.submission ? ok(body.application)
    : Response.json({ success: false, detail: 'Chưa thể lưu.' }, { status: 503 }));
  store.addWhiteBirdEvidence(draft.id, 'WB01', evidence('ev-latest'));
  await flush();
  await store.hydrateWhiteBirdStore();
  assert.equal(current(draft.id)?.requirements.wb01.evidenceFiles.at(-1)?.id, 'ev-latest');
  assert.match(store.getWhiteBirdDraftError(draft.id) ?? '', /Chưa thể lưu/);
  assert.equal((await submit(draft.id)).success, true);
  assert.equal(current(draft.id)?.requirements.wb01.evidenceFiles.at(-1)?.id, 'ev-latest');
  assert.equal(store.getWhiteBirdDraftError(draft.id), undefined);
});

test('a GET started before submission cannot restore a stale draft', async (t) => {
  const draft = sample('CCT-hydrate');
  draft.updatedAt = '2025-01-01T00:00:00Z';
  setExecutionMode('BACKEND');
  t.after(() => resetExecutionModeOverride());
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  let gets = 0;
  t.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) => {
    if (options.method === 'PUT') return ok(JSON.parse(String(options.body)).application);
    if (++gets === 2) await pending;
    return ok([draft]);
  });
  await store.hydrateWhiteBirdStore();
  const hydration = store.hydrateWhiteBirdStore();
  assert.equal((await submit(draft.id)).success, true);
  const deduplicatedHydration = store.hydrateWhiteBirdStore();
  release();
  await Promise.all([hydration, deduplicatedHydration]);
  assert.equal(gets, 2);
  assert.equal(current(draft.id)?.status, 'submitted');
});

test('supplement submission preserves the original submission timestamp', async (t) => {
  const draft = sample('CCT-supplement');
  draft.status = 'supplement_requested';
  draft.submittedAt = '2026-11-15T12:15:00Z';
  await load(t, draft, (body) => body.submission ? ok(body.application) : ok(draft));
  const result = await submit(draft.id);
  assert.equal(result.success, true);
  assert.equal(result.application?.status, 'supplement_returned');
  assert.equal(result.application?.submittedAt, draft.submittedAt);
  assert.ok(result.application?.supplementRespondedAt);
});

for (const variant of ['studentId', 'nomineeName', 'collective']) {
  test('does not apply preparer profile to a different nominee by ' + variant, async (t) => {
    const draft = sample('CCT-owner-' + variant);
    if (variant === 'studentId') draft.studentId = 'SV002';
    if (variant === 'nomineeName') draft.nomineeName = 'Người được đề cử khác';
    if (variant === 'collective') draft.nomineeType = 'COLLECTIVE';
    let puts = 0;
    await load(t, draft, ({ application }) => { ++puts; return ok(application); });
    store.syncApplicationWithProfile(draft.id, { ...nominee, className: 'Lớp mới' } as Parameters<typeof store.syncApplicationWithProfile>[1]);
    await flush();
    assert.equal(puts, 0);
    assert.deepEqual(current(draft.id), draft);
  });
}

test('failed hydration blocks cached profile writes and a retry enables current data', async (t) => {
  const draft = sample('CCT-stale');
  setExecutionMode('BACKEND');
  t.after(() => resetExecutionModeOverride());
  let gets = 0;
  let puts = 0;
  t.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) => {
    if (options.method === 'PUT') { ++puts; return ok(JSON.parse(String(options.body)).application); }
    return ++gets === 2 ? Response.json({ success: false, detail: 'Mất kết nối' }, { status: 503 }) : ok([draft]);
  });
  await store.hydrateWhiteBirdStore();
  await assert.rejects(store.hydrateWhiteBirdStore({ requireFresh: true }), /Mất kết nối/);
  const profile = { ...nominee, className: 'Lớp mới' } as Parameters<typeof store.syncApplicationWithProfile>[1];
  store.syncApplicationWithProfile(draft.id, profile);
  await flush();
  assert.equal(puts, 0);
  assert.deepEqual(current(draft.id), draft);
  await store.hydrateWhiteBirdStore({ requireFresh: true });
  store.syncApplicationWithProfile(draft.id, profile);
  await flush();
  assert.equal(puts, 1);
  assert.equal(current(draft.id)?.className, 'Lớp mới');
});
