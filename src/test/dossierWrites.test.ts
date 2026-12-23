import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hasPendingDossierWrite, queueDossierWrite } from '../shared/api/dossierWrites';

test('keeps the latest queued draft before submitting and disallows a late draft or second submit', async () => {
  const key = 'collective/demo';
  const calls: number[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const first = queueDossierWrite(key, async () => { calls.push(1); await gate; }, 'draft');
  await Promise.resolve();
  const draft = (n: number) => queueDossierWrite(key, async () => { calls.push(n); return n; }, 'draft');
  const middle = draft(2);
  const latest = draft(3);
  const submit = () => queueDossierWrite(key, async () => { calls.push(4); }, 'submit');
  const done = submit();
  assert.ok(hasPendingDossierWrite(key));
  await assert.rejects(draft(5));
  await assert.rejects(submit());
  await queueDossierWrite('white-bird/demo', async () => 1, 'save');
  assert.deepEqual(calls, [1]);
  release();
  assert.deepEqual(await Promise.all([first, middle, latest, done]), [undefined, 3, 3, undefined]);
  assert.deepEqual(calls, [1, 3, 4]);
  assert.equal(hasPendingDossierWrite(key), false);
});

test('write errors propagate and never block a later save or retry', async () => {
  const key = 'white-bird/retry';
  const failure = async () => { throw new Error('offline'); };
  const first = queueDossierWrite(key, failure, 'draft');
  const saved = queueDossierWrite(key, async () => 'new', 'save');
  await assert.rejects(first, /offline/);
  assert.equal(await saved, 'new');
  await assert.rejects(queueDossierWrite(key, failure, 'submit'), /offline/);
  assert.equal(hasPendingDossierWrite(key), false);
  assert.equal(await queueDossierWrite(key, async () => 'ok', 'submit'), 'ok');
});
