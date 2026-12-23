import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CollectivePreSubmitDialog } from '../components/collective/CollectivePreSubmitDialog';
import { CollectivePortal } from '../components/collective/CollectivePortal';
import * as workspace from '../components/collective/hooks/useCollectiveWorkspace';
import { setExecutionMode } from '../shared/config/executionMode';
import {
  INITIAL_DEMO_COLLECTIVE_APPLICATION,
  getCollectiveApplicationById,
  getCollectiveSaveError,
  hydrateCollectiveStore,
  resetCollectiveStore,
  saveCollectiveApplication,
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
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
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
  for (const override of [{ id: 'another' }, { status: 'draft' }, { submittedAt: null }, { submittedAt: 'bad' }]) {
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
  await flush();
  const pending = submit();
  try {
    hydrateCollectiveStore([draft]);
    assert.deepEqual(current().tt01.evidenceFiles, files);
    assert.equal(current().status, 'draft');
    assert.equal((await submit()).success, false);
    assert.equal(requests.length, 1);
  } finally {
    release();
  }
  assert.equal((await pending).success, true);
  assert.deepEqual(requests[1].tt01.evidenceFiles, files);
  hydrateCollectiveStore([draft]);
  assert.equal(current().status, 'city_unassigned');
  hydrateCollectiveStore([{ ...current(), updatedAt: '2026-12-23T12:05:00.000Z', status: 'city_in_review' }]);
  assert.equal(current().status, 'city_in_review');
});

test('failed autosave reports the API error, keeps unsynced changes and can retry without submitting', async () => {
  let calls = 0;
  globalThis.fetch = async (_, options) => {
    const { application, submission } = JSON.parse(String(options?.body));
    assert.equal(submission, false);
    if (++calls === 1) return Response.json({ detail: 'Đang lưu hồ sơ.' }, { status: 409 });
    return Response.json({ success: true, data: application });
  };
  updateCollectiveRequirement(draft.id, 'tt02', { notes: 'Chỉnh sửa mới nhất' });
  await flush();
  assert.match(getCollectiveSaveError(draft.id)!, /Đang lưu hồ sơ/);
  hydrateCollectiveStore([draft]);
  assert.equal(current().tt02.notes, 'Chỉnh sửa mới nhất');
  saveCollectiveApplication(current());
  await flush();
  assert.equal(getCollectiveSaveError(draft.id), undefined);
  assert.equal(current().status, 'draft');
  assert.equal(calls, 2);
});

test('a rejected draft cannot hide a confirmed submission from another tab', async () => {
  globalThis.fetch = async () => Response.json({ detail: 'Hồ sơ đã thay đổi.' }, { status: 409 });
  updateCollectiveRequirement(draft.id, 'tt02', { notes: 'Thay đổi ở tab cũ' });
  await flush();
  assert.ok(getCollectiveSaveError(draft.id));
  hydrateCollectiveStore([{ ...draft, status: 'city_unassigned', submittedAt, updatedAt: submittedAt }]);
  assert.equal(current().status, 'city_unassigned');
  assert.equal(getCollectiveSaveError(draft.id), undefined);
});

test('only a confirmed supplement return closes the pending collective request', async () => {
  const supplement: CollectiveApplication = {
    ...draft,
    submittedAt,
    status: 'city_supplement_pending',
    supplementRequests: [{
      id: 'sup-1', requirementId: 'TT01', status: 'pending', allowedActions: ['addEvidence'],
      requestedByOfficerId: 'officer', requestedByOfficerName: 'Cán bộ', requestedAt: submittedAt,
      targetUserEmail: draft.preparedByUserEmail, targetUserName: actor.name, reason: 'Bổ sung',
    }],
  };
  hydrateCollectiveStore([supplement]);
  globalThis.fetch = async () => { throw new Error('offline'); };
  assert.equal((await submit()).success, false);
  assert.deepEqual(current(), supplement);
  globalThis.fetch = async (_, options) => accepted(JSON.parse(String(options?.body)).application);
  assert.equal((await submit()).success, true);
  assert.equal(current().status, 'city_supplement_returned');
  assert.equal(current().supplementRequests[0].status, 'returned');
});

test('failed staff review writes do not block a subsequent refresh of the server status', async () => {
  const intake: CollectiveApplication = { ...draft, submittedAt, status: 'city_unassigned' };
  hydrateCollectiveStore([intake]);
  globalThis.fetch = async () => Response.json({ detail: 'Không thể lưu.' }, { status: 409 });
  saveCollectiveApplication({ ...intake, status: 'city_assigned' });
  await flush();
  hydrateCollectiveStore([intake]);
  assert.equal(current().status, 'city_unassigned');
});

test('confirmation dialog disables actions while sending and keeps server errors visible for retry', () => {
  const dialog = (isSubmitting: boolean, submissionError?: string) => renderToStaticMarkup(
    createElement(CollectivePreSubmitDialog, {
      isOpen: true, isSubmitting, submissionError, application: draft,
      onClose: () => {}, onConfirmSubmit: () => {},
    })
  );
  assert.equal(dialog(true).match(/<button[^>]* disabled=/g)?.length, 3);
  const failed = dialog(false, 'Đang lưu hồ sơ.');
  assert.match(failed, /role="alert"[^>]*>[^<]*Đang lưu hồ sơ/);
  assert.doesNotMatch(failed, /<button[^>]* disabled=/);
});

test('collective portal hides cached data and creation controls until backend hydration, but not in demo', () => {
  const render = () => renderToStaticMarkup(createElement(CollectivePortal, {
    currentEmail: draft.preparedByUserEmail,
  }));
  const loading = render();
  assert.equal(loading.includes(draft.collectiveName), false);
  assert.match(loading, /Đang tải hồ sơ tập thể/);
  assert.doesNotMatch(loading, /Khởi tạo hồ sơ|Vào không gian kê khai/);
  setExecutionMode('DEMO');
  assert.ok(render().includes(draft.collectiveName));
});

test('beforeunload protects unsaved form changes, pending writes and failed drafts until retry succeeds', async () => {
  const shouldWarn = (editing = false) => {
    const event = new Event('beforeunload', { cancelable: true });
    workspace.warnBeforeLeavingCollective(event as BeforeUnloadEvent, draft.id, editing);
    return event.defaultPrevented;
  };
  assert.equal(shouldWarn(), false);
  assert.equal(shouldWarn(true), true);
  globalThis.fetch = async () => Response.json({ detail: 'Offline' }, { status: 503 });
  updateCollectiveRequirement(draft.id, 'tt02', { notes: 'Ghi chú chưa lưu' });
  assert.equal(shouldWarn(), true);
  await flush();
  assert.equal(shouldWarn(), true);
  globalThis.fetch = async () => Response.json({ success: true, data: current() });
  saveCollectiveApplication(current());
  await flush();
  assert.equal(shouldWarn(), false);
});
