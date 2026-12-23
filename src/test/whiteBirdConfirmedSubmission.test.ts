import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import * as store from '../components/white-bird/whiteBirdStore.js';
import type { WhiteBirdApplication } from '../components/white-bird/whiteBirdTypes.js';
import { resetExecutionModeOverride, setExecutionMode } from '../shared/config/executionMode.js';

const submit = store.submitWhiteBirdApplicationConfirmed ?? store.submitWhiteBirdApplication;

function sample(id: string) {
  return {
    id, status: 'draft', category: 'UOM_MAM', institutionName: 'Trường Đại học Bách khoa – ĐHĐN',
    requirements: {
      wb01: { nominatingUnitName: 'Đơn vị', endorsementSummary: 'Văn bản', evidenceFiles: [{ id: 'ev-1' }] },
      wb02: { reportTitle: 'Báo cáo', solutionAndExecution: 'Nội dung', impactAndResults: 'Kết quả',
        commitmentConfirmed: true, evidenceFiles: [{ id: 'ev-2' }] },
      wb03: { evidenceFiles: [] },
    },
  } as WhiteBirdApplication;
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
  store.syncApplicationWithProfile(draft.id, { institutionName: draft.institutionName } as Parameters<typeof store.syncApplicationWithProfile>[1]);
  await flush();
  assert.equal(puts, 0);
});
