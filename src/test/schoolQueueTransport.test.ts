import assert from 'node:assert/strict';
import { test } from 'node:test';
import { backendServicesAdapter } from '../entities/services/backendAdapter';

test('the school queue can request a scoped summary without preloading detail', async (t) => {
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    requests.push(input);
    return Response.json({ success: true, data: [] });
  });

  await Reflect.apply(backendServicesAdapter.schoolReview.listSchoolQueue, null, [
    'unit-ued',
    'summary',
  ]);

  assert.deepEqual(requests, ['/api/v2/portal/school-review/applications?unitId=unit-ued&view=summary']);
});
