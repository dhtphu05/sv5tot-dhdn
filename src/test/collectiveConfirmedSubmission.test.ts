import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { setExecutionMode } from '../shared/config/executionMode';
import {
  INITIAL_DEMO_COLLECTIVE_APPLICATION,
  getCollectiveApplicationById,
  hydrateCollectiveStore,
  resetCollectiveStore,
  submitCollectiveAndConfirm,
  updateCollectiveRequirement,
} from '../staff/collectiveStore';
import type { CollectiveApplication } from '../staff/collectiveTypes';

const draft = { ...INITIAL_DEMO_COLLECTIVE_APPLICATION, id: 'COL-confirm-01' };
const actor = { name: 'Đại diện', role: 'Đại diện tập thể' };
const submittedAt = '2026-12-23T12:03:00.000Z';
const originalFetch = globalThis.fetch;
const submit = () => submitCollectiveAndConfirm(draft.id, actor);
const current = () => getCollectiveApplicationById(draft.id)!;
const accepted = (application: CollectiveApplication) =>
  Response.json({ success: true, data: { ...application, submittedAt, updatedAt: submittedAt } });

beforeEach(() => {
  setExecutionMode('BACKEND');
  hydrateCollectiveStore([draft]);
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  resetCollectiveStore();
  setExecutionMode('DEMO');
});

test('server rejection leaves collective draft and evidence intact, then retries with an explicit submission', async () => {
  const requests: RequestInit[] = [];
  globalThis.fetch = async (_, options) => {
    requests.push(options!);
    if (requests.length === 1) return Response.json({ success: false, error: 'Đã hết hạn nộp' }, { status: 400 });
    return accepted(JSON.parse(String(options?.body)).application);
  };
  const failed = await submit();
  assert.equal(failed.success, false);
  assert.match(failed.message, /Đã hết hạn nộp/);
  assert.deepEqual(current(), draft);
  const retried = await submit();
  assert.equal(retried.success, true);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].method, 'PUT');
  assert.equal(JSON.parse(String(requests[1].body)).submission, true);
  assert.equal(current().submittedAt, submittedAt);
  assert.equal(current().status, 'city_unassigned');
  assert.equal(current().auditHistory.length, draft.auditHistory.length + 1);
});

test('HTTP 200 does not confirm a different, unsubmitted or undated collective dossier', async () => {
  for (const override of [{ id: 'another' }, { status: 'draft' }, { submittedAt: null }]) {
    globalThis.fetch = async (_, options) => Response.json({
      success: true,
      data: { ...JSON.parse(String(options?.body)).application, ...override },
    });
    assert.equal((await submit()).success, false);
    assert.deepEqual(current(), draft);
  }
});

test('a pending draft save cannot race submission or lose latest files during stale hydration', async () => {
  const requests: CollectiveApplication[] = [];
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => { release = resolve; });
  globalThis.fetch = async (_, options) => {
    const { application, submission } = JSON.parse(String(options?.body));
    requests.push(application);
    if (submission) return accepted(application);
    await waiting;
    return Response.json({ success: true, data: application });
  };
  const files = draft.tt01.evidenceFiles.map((file) => ({ ...file, id: 'latest' }));
  updateCollectiveRequirement(draft.id, 'tt01', { evidenceFiles: files });
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  const pending = submit();
  try {
    hydrateCollectiveStore([draft]);
    assert.deepEqual(current().tt01.evidenceFiles, files);
    assert.equal(current().status, 'draft');
    assert.equal(requests.length, 1);
  } finally {
    release();
  }
  assert.equal((await pending).success, true);
  assert.deepEqual(requests[1].tt01.evidenceFiles, files);
  hydrateCollectiveStore([draft]);
  assert.equal(current().status, 'city_unassigned');
});
