import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  apiRequest,
  getApiActorContext,
  setApiActorContext,
} from '../shared/api/httpClient';

const coordination = readFileSync(
  new URL('../features/staff-workflow/useStaffWorkflowCoordination.ts', import.meta.url),
  'utf8'
);
const mutations = readFileSync(
  new URL('../staff/components/review/useOfficerReviewMutations.ts', import.meta.url),
  'utf8'
);

test('a review-workspace save uses the active staff session', async (t) => {
  const request = coordination.match(/\/review-workspace`,([\s\S]*?)\n\s*\)\s*\.(?:then|catch)/)?.[1];
  assert.ok(request, 'Expected the API call that saves the review workspace');
  assert.match(request, /method:\s*'PUT'/);
  assert.doesNotMatch(request, /\bactor\s*:|\bAuthorization\s*:/);

  const previousActor = getApiActorContext();
  t.after(() => setApiActorContext(previousActor));
  const sessionId = randomUUID();
  setApiActorContext({ role: 'SCHOOL_OFFICER', token: sessionId });

  const fetch = t.mock.method(globalThis, 'fetch', async (_input: RequestInfo | URL, _options?: RequestInit) =>
    new Response(JSON.stringify({ success: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  );
  await apiRequest('/api/v2/portal/individual/applications/test-application/review-workspace', {
    method: 'PUT',
    body: { workspaceState: { reviewStage: 'SCHOOL' } },
  });

  assert.equal(fetch.mock.callCount(), 1);
  const options = fetch.mock.calls[0].arguments[1];
  assert.ok(options);
  assert.equal(new Headers(options.headers).get('Authorization'), `Bearer ${sessionId}`);
});

test('completion and criterion results are reported after the workspace save responds', () => {
  assert.match(
    coordination,
    /\.then\(\s*\(\)\s*=>\s*onPersisted\?\.\(true\),\s*\(error\)\s*=>\s*\{[\s\S]*?SCHOOL_SUPPLEMENT_[\s\S]*?setSchoolReviewAttempt\([\s\S]*?onPersisted\?\.\(false\);\s*\}\s*\)/
  );

  for (const handlerName of [
    'handleConfirmCompleteApplicationReview',
    'handleRecordCriterionConclusion',
  ]) {
    const handler = mutations.match(
      new RegExp(`const ${handlerName} = useCallback\\([\\s\\S]*?(?=\\n  const handle)`)
    )?.[0];
    assert.ok(handler, `Expected ${handlerName}`);
    assert.match(handler, /\(saved\)\s*=>\s*\{[\s\S]*?showToast\(\s*saved\s*\?/);
    assert.equal(handler.match(/\bshowToast\(/g)?.length, 1);
  }
});
