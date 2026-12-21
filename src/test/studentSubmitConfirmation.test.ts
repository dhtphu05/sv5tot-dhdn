import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { INITIAL_STUDENT_APPLICATION } from '../demo/fixtures/studentApplication';
import { useStudentPortalWorkflow, type UseStudentPortalWorkflowOptions } from '../features/student-portal/useStudentPortalWorkflow';
import { useStudentDeclarationAndEvidenceModals } from '../features/student-application/useStudentDeclarationAndEvidenceModals';
import { useStudentSupplementWorkflow } from '../features/student-application/useStudentSupplementWorkflow';
import { resetExecutionModeOverride, setExecutionMode } from '../shared/config/executionMode';

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  resetExecutionModeOverride();
});

const request = { id: 'a', criterionId: 'academic', status: 'active', staffStatus: 'waiting_student' };
const app = {
  ...INITIAL_STUDENT_APPLICATION,
  applicationId: 'test-submit',
  status: 'supplement_required',
  supplementRequests: [request, { ...request, id: 'b' }],
};
const returned = { ...request, status: 'completed', staffStatus: 'student_returned' };
const accepted = {
  success: true,
  confirmedRequestId: request.id,
  application: { ...app, supplementRequests: [returned, app.supplementRequests[1]] },
};
function harness(data: typeof app = app) {
  setExecutionMode('BACKEND');
  const changes: string[] = [];
  const alerts: string[] = [];
  const notices: string[] = [];
  const saved: typeof app[] = [];
  let hooks!: ReturnType<typeof useStudentSupplementWorkflow>;
  let portal!: ReturnType<typeof useStudentPortalWorkflow>;
  const record = (name: string) => () => { changes.push(name); };
  function Harness() {
    portal = useStudentPortalWorkflow({
      activeStoreState: { application: app },
      studentIdentity: app.student,
      setSharedApplication: (v: typeof app) => { saved.push(v); },
      setAppSubmissionState: (state: string) => { changes.push(state); },
      setHomeScenario: record('home'),
      setPrototypeScenarioId: record('scenario'),
      setStaffApplications: record('staff'),
      setOfficerWorkspaceMap: record('workspace'),
      setOfficerStudentAppMap: record('staffApp'),
      setStaffNotifications: record('staffNotifs'),
      setNotifications: record('notifications'),
    } as unknown as UseStudentPortalWorkflowOptions);
    hooks = useStudentSupplementWorkflow({
      initialData: data, application: data,
      initialSubmissionState: 'supplement_required', submissionState: 'supplement_required',
      setSubmissionState: (state) => { changes.push(String(state)); },
      setApplication: record('app'), setActivities: record('activity'),
      setExpandedCriteria: record('expand'), setExpandedRowId: record('row'),
      setHighlightedRequirementId: record('highlight'),
      showToast: (msg) => { notices.push(msg); },
      setSubmissionError: (msg: string | null) => { if (msg) alerts.push(msg); },
      onSupplementBusinessResolved: portal.handleSupplementBusinessResolved,
    });
    return null;
  }
  renderToString(createElement(Harness));
  return { hooks, portal, changes, alerts, notices, saved };
}

test('failed supplement stays editable and can be retried without falsely closing anything', async () => {
  const h = harness();
  globalThis.fetch = async () => Response.json({ detail: 'Đã hết hạn gửi bổ sung.', code: 'SUPPLEMENT_WINDOW_CLOSED' }, { status: 400 });
  await h.hooks.handleConfirmSendSupplement('a', 'demo');
  assert.equal(h.changes.length, 0);
  assert.equal(h.saved.length, 0);
  assert.equal(h.notices.length, 0);
  assert.match(h.alerts[0], /hết hạn/i);
  globalThis.fetch = async () => Response.json(accepted);
  await h.hooks.handleConfirmSendSupplement('a', 'demo');
  assert.equal(h.notices.length, 1);
  assert.equal(h.saved[0].supplementRequests[1].status, 'active');
});

test('one pending POST at a time, server decides remaining requests, preserve pending draft', async () => {
  const h = harness();
  let resolve!: (response: Response) => void;
  const response = new Promise<Response>((r) => { resolve = r; });
  const bodies: Record<string, unknown>[] = [];
  globalThis.fetch = async (_, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    return response;
  };
  const pending = h.hooks.handleConfirmSendSupplement('a', 'new note');
  const duplicate = h.hooks.handleConfirmSendSupplement('b');
  assert.equal(h.changes.length, 0);
  assert.equal(h.saved.length, 0);
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].requestId, 'a');
  assert.equal(bodies[0].explanation, 'new note');
  assert.equal(bodies[0].isFullyCompleted, undefined);
  resolve(Response.json({ ...accepted, application: {
    ...accepted.application,
    pendingRevision: { criteria: [{ id: 'pending' }] },
    supplementRequests: [returned, { ...request, id: 'server-added' }],
  } }));
  await Promise.all([pending, duplicate]);
  assert.equal(h.saved[0].criteria[0].id, 'pending');
  assert.equal(h.saved[0].supplementRequests[1].id, 'server-added');
  assert.ok(h.changes.includes('supplement_required'));
  assert.ok(!h.changes.includes('workspace'));
  assert.equal(h.notices.length, 1);
});

test('unconfirmed, unrelated or still-open response never displays success', async () => {
  const h = harness();
  for (const payload of [
    {}, { ...accepted, confirmedRequestId: 'b' }, { ...accepted, application: app },
    { ...accepted, application: { ...accepted.application, applicationId: 'other' } },
  ]) {
    globalThis.fetch = async () => Response.json(payload);
    await h.hooks.handleConfirmSendSupplement('a');
  }
  assert.equal(h.alerts.length, 4);
  assert.equal(h.saved.length + h.changes.length + h.notices.length, 0);
});

test('final acknowledgement comes only from the selected confirmed request', async () => {
  const h = harness();
  globalThis.fetch = async () => Response.json({ ...accepted, application: {
    ...accepted.application, status: 'supplement_sent', supplementRequests: [returned],
  } });
  await h.hooks.handleConfirmSendSupplement('a');
  assert.ok(h.changes.includes('supplement_sent'));
  assert.ok(h.changes.includes('activity'));
  assert.match(h.notices[0], /toàn bộ/);
});

test('full resubmission conflict does not update a single status or overwrite the draft', async () => {
  const h = harness();
  globalThis.fetch = async () => Response.json({ detail: 'Không thể nộp lại.', code: 'SUBMISSION_STATE_CHANGED' }, { status: 409 });
  await assert.rejects(async () => h.portal.handleApplicationSubmitted(app), /nộp lại/);
  assert.equal(h.changes.length + h.saved.length, 0);
});


test('the modal waits for draft persistence, keeps edits on failure, then explicitly prompts to send', async () => {
  setExecutionMode('BACKEND');
  const notices: string[] = [];
  const saved: string[] = [];
  let modals!: ReturnType<typeof useStudentDeclarationAndEvidenceModals>;
  function Harness() {
    modals = useStudentDeclarationAndEvidenceModals({
      initialData: app, application: app, submissionState: 'supplement_required',
      setApplication: () => { saved.push('app'); },
      showToast: (message: string) => { notices.push(message); },
      recordSupplementDeclarationEdit: () => { saved.push('change'); },
    } as unknown as Parameters<typeof useStudentDeclarationAndEvidenceModals>[0]);
    return null;
  }
  renderToString(createElement(Harness));
  const save = async () => modals.handleSaveDeclarationFromModal('academic-gpa', { value: 'GPA' }, [], 'decl-gpa');
  globalThis.fetch = async () => Response.json({ detail: 'Lỗi lưu' }, { status: 503 });
  await assert.rejects(save);
  assert.equal(saved.length + notices.length, 0);
  globalThis.fetch = async () => Response.json({ success: true, data: app });
  await save();
  assert.deepEqual(saved, ['app', 'change']);
  assert.match(notices[0], /Gửi bổ sung/);
});


test('on reload, only the open request matching the saved draft file can offer to send it', () => {
  const first = app.criteria.find(c => c.id === 'volunteer')!.requirements[0];
  const [a, b, c] = first.declarations;
  const makeRequest = (id: string, declarationId: string) => ({
    ...request, id, declarationId, scopeLevel: 'declaration',
    criterionId: 'volunteer', requirementId: first.id, allowedActions: ['addEvidence'],
  });
  const data = {
    ...app, draftEvidenceIds: [b.evidenceFiles[0].id, c.evidenceFiles[0].id],
    supplementRequests: [
      makeRequest('first', a.id), makeRequest('second', app.applicationId + '__' + b.id),
      { ...makeRequest('closed', c.id), status: 'completed' },
    ],
  };
  const h = harness(data);
  assert.deepEqual(Object.keys(h.hooks.supplementChangesMap), ['second']);
  assert.deepEqual(h.hooks.supplementChangesMap.second.addedEvidenceFiles.map(f => f.id), [b.evidenceFiles[0].id]);
  assert.equal(h.saved.length + h.changes.length + h.notices.length, 0);
});

test('an expired or unknown request cannot fall through to a different live request', async () => {
  const h = harness({ ...app, supplementRequests: [{ ...request, isDeadlinePassed: true }, app.supplementRequests[1]] } as typeof app);
  let calls = 0;
  globalThis.fetch = async () => { calls++; return Response.json(accepted); };
  await h.hooks.handleConfirmSendSupplement('invalid');
  await h.hooks.handleConfirmSendSupplement('a');
  assert.equal(calls, 0);
  assert.equal(h.alerts.length, 2);
});

test('network loss preserves draft and avoids a success notice', async () => {
  const h = harness();
  globalThis.fetch = async () => { throw new Error('test-offline'); };
  await h.hooks.handleConfirmSendSupplement('a');
  assert.equal(h.saved.length + h.changes.length + h.notices.length, 0);
  assert.match(h.alerts[0], /chưa xác nhận/i);
});

test('only server-confirmed draft attachments can be detached, with a successful declaration PUT', async () => {
  setExecutionMode('BACKEND');
  const reqId = 'academic-gpa';
  const declId = 'decl-gpa';
  const getFiles = () => current.criteria.find(c => c.id === 'academic')!.requirements
    .find(r => r.id === reqId)!.declarations.find(d => d.id === declId)!.evidenceFiles;
  let current = { ...app, draftEvidenceIds: ['other-draft'] };
  const [original] = getFiles();
  const old = { ...original, isNewlyAddedSupplement: true };
  const added = { ...old, id: 'new-draft' };
  const changes: string[] = [];
  let modals!: ReturnType<typeof useStudentDeclarationAndEvidenceModals>;
  function Harness() {
    modals = useStudentDeclarationAndEvidenceModals({
      initialData: app, application: current, submissionState: 'supplement_required',
      setApplication: (value: typeof current | ((prev: typeof current) => typeof current)) => {
        current = typeof value === 'function' ? value(current) : value;
      },
      showToast: () => {}, recordSupplementDeclarationEdit: () => {},
      recordSupplementEvidenceAdded: (_: string, __: string, files: {id: string}[]) => changes.push(...files.map(f => f.id)),
      recordSupplementEvidenceRemoved: (_: string, __: string, id: string) => changes.push('removed-' + id),
    } as unknown as Parameters<typeof useStudentDeclarationAndEvidenceModals>[0]);
    return null;
  }
  const refresh = () => renderToString(createElement(Harness));
  refresh();
  const puts: string[][] = [];
  const save: typeof fetch = async (url, init) => {
    assert.match(String(url), /\/declarations$/);
    assert.equal(init?.method, 'PUT');
    const body = JSON.parse(String(init?.body));
    assert.equal(body.declaration.id, declId);
    const ids = body.declaration.evidenceFiles.map((f: { id: string }) => f.id);
    puts.push(ids);
    const draftEvidenceIds = ['other-draft', ...ids.filter((id: string) => id === added.id)];
    return Response.json({ success: true, data: { ...app, draftEvidenceIds } });
  };
  globalThis.fetch = save;
  await modals.handleSaveDeclarationFromModal(reqId, { value: 'GPA' }, [old, added], declId);
  assert.deepEqual(current.draftEvidenceIds, ['other-draft', added.id]);
  assert.deepEqual(changes, [added.id]);
  refresh();
  await assert.rejects(async () => modals.handleDeleteEvidence(reqId, declId, old.id));
  assert.equal(puts.length, 1);
  globalThis.fetch = async () => Response.json({ detail: 'Lỗi lưu' }, { status: 503 });
  await assert.rejects(async () => modals.handleDeleteEvidence(reqId, declId, added.id));
  assert.deepEqual(changes, [added.id]);
  assert.deepEqual(getFiles().map(f => f.id), [old.id, added.id]);
  globalThis.fetch = save;
  await modals.handleDeleteEvidence(reqId, declId, added.id);
  assert.deepEqual(current.draftEvidenceIds, ['other-draft']);
  assert.deepEqual(getFiles().map(f => f.id), [old.id]);
  assert.deepEqual(changes, [added.id, 'removed-' + added.id]);
  assert.deepEqual(puts, [[old.id, added.id], [old.id]]);
});

test('a failed inline upload cannot silently attach a file to a supplement', async () => {
  setExecutionMode('BACKEND');
  const changes: string[] = [];
  const alerts: string[] = [];
  let modals!: ReturnType<typeof useStudentDeclarationAndEvidenceModals>;
  function Harness() {
    modals = useStudentDeclarationAndEvidenceModals({
      initialData: app, application: app, submissionState: 'supplement_required',
      setSubmissionError: (msg: string) => { alerts.push(msg); },
      setApplication: () => { changes.push('saved'); },
      recordSupplementEvidenceAdded: () => { changes.push('attached'); },
      showToast: () => { changes.push('toast'); },
    } as unknown as Parameters<typeof useStudentDeclarationAndEvidenceModals>[0]);
    return null;
  }
  renderToString(createElement(Harness));
  globalThis.fetch = async () => { throw new Error('test-offline'); };
  await modals.handleAddEvidence('academic-gpa', 'decl-gpa', [new File([], 'test.pdf')]);
  assert.deepEqual(changes, []);
  assert.match(alerts[0], /chưa lưu được minh chứng/i);
});
