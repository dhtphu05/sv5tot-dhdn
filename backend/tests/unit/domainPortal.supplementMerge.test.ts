import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mergeSupplementApplication } from '../../src/modules/domainPortal/domainPortal.supplementMerge';

const evidence = (id: string) => ({ id, name: id + '.jpg', status: 'ready' });
const decl = (id: string, ...files: string[]) => ({ id, value: id, evidenceFiles: files.map(evidence) });
const request = (declarationId: string) => ({
  criterionId: 'academic', requirementId: 'academic-gpa', declarationId, allowedActions: ['addEvidence'],
});
const resolve = (file: Record<string, any>) => evidence(file.id);

function snapshot(gpa: string[], notes: string[] = [], other: string[] = []) {
  const requirements = [
    { id: 'academic-gpa', declarations: [decl('page', ...gpa), decl('notes', ...notes)] },
    { id: 'academic-science', declarations: [decl('research', ...other)] },
  ];
  return {
    criteria: [{ id: 'academic', requirements, groups: [{ requirements: structuredClone(requirements) }] }],
    otherAchievements: [decl('outside', 'original-other')],
  };
}
const app = { applicationId: 'APP', status: 'supplement_required', ...snapshot(['original']) };
const files = (row: any, index = 0, grouped = false) => {
  const criterion = row.criteria[0];
  const reqs = grouped ? criterion.groups[0].requirements : criterion.requirements;
  return reqs[0].declarations[index].evidenceFiles.map((e: any) => e.id);
};

test('a later reply from a stale client cannot erase the earlier transcript or publish unrelated drafts', () => {
  const existing = { ...app, pendingRevision: snapshot(['original', 'transcript'], ['note'], ['draft-only']) };
  const copy = structuredClone(existing);
  const first = mergeSupplementApplication(existing, existing.pendingRevision, [request('APP__page')], resolve);
  assert.deepEqual(existing, copy);
  assert.deepEqual(files(first), ['original', 'transcript']);
  assert.deepEqual(files(first, 1), []);
  assert.deepEqual(files(first.pendingRevision, 1), ['note']);
  const stale = { ...snapshot([], ['note']), status: 'approved', otherAchievements: [] };
  const second = mergeSupplementApplication(first, stale, [request('notes')], resolve);
  for (const grouped of [true, false]) {
    assert.deepEqual(files(second, 0, grouped), ['original', 'transcript']);
    assert.deepEqual(files(second, 1, grouped), ['note']);
  }
  assert.deepEqual(second.criteria[0].requirements[1], app.criteria[0].requirements[1]);
  assert.deepEqual(second.pendingRevision.criteria[0].requirements[1], existing.pendingRevision.criteria[0].requirements[1]);
  assert.deepEqual(second.otherAchievements, app.otherAchievements);
  assert.equal(second.status, app.status);
  assert.match(second.criteria[0].shortSummary, /3 minh chứng/);
});

test('preserve every existing file on the same declaration, deduplicate and validate only additions', () => {
  const submitted = snapshot(['first', 'second']);
  const incoming = snapshot(['first', 'third', 'third']);
  const calls: string[] = [];
  const result = mergeSupplementApplication(submitted, incoming, [request('page')], (file, req, id) => {
    calls.push([file.id, req, id].join('/'));
    return { id: file.id, name: 'verified' };
  });
  assert.deepEqual(calls, ['third/academic-gpa/page']);
  assert.deepEqual(files(result), ['first', 'second', 'third']);
  const added = result.criteria[0].requirements[0].declarations[0].evidenceFiles[2];
  assert.equal(added.name, 'verified');
  assert.equal(added.isNewlyAddedSupplement, true);
  assert.deepEqual(files(result, 0, true), files(result));
});

test('a saved revision can be sent by scope without sending siblings, or sending a second copy', () => {
  const existing = { ...app, pendingRevision: snapshot(['original', 'new']) };
  const result = mergeSupplementApplication(existing, undefined, [request('page')], resolve);
  assert.equal(result.pendingRevision, undefined);
  const again = mergeSupplementApplication(result, existing.pendingRevision, [request('page')], resolve);
  assert.deepEqual(files(again), ['original', 'new']);
});

test('client declaration edits and new declarations require permission, and staff fields stay locked', () => {
  const incoming = snapshot(['original']);
  const d = incoming.criteria[0].requirements[0].declarations[0];
  Object.assign(d, { value: 'edited', reviewState: 'passed', evidenceFiles: [] });
  const rejected = mergeSupplementApplication(app, incoming, [request('page')], resolve);
  assert.equal(rejected.criteria[0].requirements[0].declarations[0].value, 'page');
  const req = { criterionId: 'academic', requirementId: 'academic-gpa', allowedActions: ['editDeclaration', 'addDeclaration', 'addEvidence'] };
  incoming.criteria[0].requirements[0].declarations.push(decl('fresh', 'uploaded'));
  const updated = mergeSupplementApplication(app, incoming, [req], resolve);
  const target = updated.criteria[0].requirements[0].declarations[0];
  assert.equal(target.value, 'edited');
  assert.equal(target.reviewState, undefined);
  assert.deepEqual(files(updated, 2, true), ['uploaded']);
  assert.throws(() => mergeSupplementApplication(app, incoming, [{ ...req, allowedActions: ['editDeclaration'] }], resolve));
});

test('only the requested criterion can be changed, and flat / grouped declaration lists agree', () => {
  const incoming = snapshot(['original'], ['note'], ['research-file']);
  incoming.criteria[0].requirements = [];
  const result = mergeSupplementApplication(app, incoming, [{ criterionId: 'academic', requirementId: 'ACADEMIC' }], resolve);
  assert.deepEqual(files(result, 1), ['note']);
  assert.deepEqual(result.criteria[0].requirements, result.criteria[0].groups[0].requirements);
  assert.equal(result.criteria[0].requirements[1].declarations[0].evidenceFiles[0].id, 'research-file');
});

test('missing scope, a stale reply omitting unsent saved files, or failed storage validation cannot succeed silently', () => {
  assert.throws(() => mergeSupplementApplication(app, app, [request('unknown')], resolve));
  assert.throws(() => mergeSupplementApplication(app, app, [request('OTHER__page')], resolve));
  const existing = { ...app, pendingRevision: snapshot(['new']) };
  assert.throws(() => mergeSupplementApplication(existing, app, [request('page')], resolve));
  assert.throws(() => mergeSupplementApplication(existing, undefined, [request('page')], () => { throw Error('upload failed'); }), /upload failed/);
  assert.deepEqual(files(existing), ['original']);
});

test('explanation-only replies preserve existing files and allow no data changes', () => {
  const result = mergeSupplementApplication(app, undefined, [request('page')], resolve);
  assert.deepEqual(result, app);
});

test('stale grouped mirrors are reconciled without discarding files exclusive to either representation', () => {
  const submitted = snapshot(['page-1']);
  submitted.criteria[0].groups[0].requirements[0].declarations = [decl('page', 'page-2'), decl('notes')];
  const incoming = snapshot(['page-3']);
  const merged = mergeSupplementApplication(submitted, incoming, [request('page')], resolve);
  assert.deepEqual(files(merged), ['page-1', 'page-2', 'page-3']);
  assert.deepEqual(files(merged, 0, true), files(merged));
});

test('the browser cannot move a declaration from another requirement, or attach unverified evidence', () => {
  const incoming = snapshot(['new']);
  const scope = { criterionId: 'academic', requirementId: 'academic-gpa', allowedActions: ['addDeclaration', 'addEvidence'] };
  incoming.criteria[0].requirements[0].declarations.push(decl('research', 'newer'));
  assert.throws(() => mergeSupplementApplication(app, incoming, [scope], resolve));
  assert.throws(() => mergeSupplementApplication(app, incoming, [request('page')], () => evidence('other')));
  assert.throws(() => mergeSupplementApplication(app, incoming, [{ ...request('page'), allowedActions: ['editDeclaration'] }], resolve));
});

test('incomplete browser data cannot consume a saved draft or an open request', () => {
  const existing = { ...app, pendingRevision: snapshot(['original', 'pending']) };
  assert.throws(() => mergeSupplementApplication(existing, { criteria: [] }, [request('page')], resolve));
  assert.throws(() => mergeSupplementApplication(existing, { criteria: [null] }, [request('page')], resolve));
});

test('sending the only change removes obsolete supplement status from the student revision', () => {
  const draft = snapshot(['original', 'new']);
  Object.assign(draft.criteria[0].requirements[0], { status: 'supplement' });
  const result = mergeSupplementApplication({ ...app, pendingRevision: draft }, draft, [request('page')], resolve);
  assert.equal(result.pendingRevision, undefined);
});

test('volunteer summary retains correct day and evidence counts after adding a declaration', () => {
  const volunteer = (ds: any[]) => ({ criteria: [{ id: 'volunteer', requirements: [{id:'v', declarations:ds}] }] });
  const first = { ...decl('a'), metadata: { days: '2' } };
  const second = { ...decl('b','proof'), value: 'Hiến máu' };
  const scope = { criterionId:'volunteer', requirementId:'v', allowedActions:['addDeclaration'] };
  const result = mergeSupplementApplication(volunteer([first]), volunteer([first, second]), [scope], resolve);
  assert.equal(result.criteria[0].shortSummary, '2 hoạt động đã khai · 1 minh chứng · 3/3 ngày tình nguyện (1 lần hiến máu)');
});
