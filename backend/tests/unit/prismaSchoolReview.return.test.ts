import assert from 'node:assert/strict';
import { it } from 'node:test';
import { PrismaSchoolReviewRepository } from '../../src/modules/schoolReviews/prismaSchoolReview.repository';

for (const remaining of [0, 1]) {
  it('recounts actual waiting school requests in the same response transaction, pending ' + remaining, async t => {
    const repository = new PrismaSchoolReviewRepository();
    const data = { supplementRequestId: 'request', responderUserId: 'student', responderNameSnapshot: 'SV',
      explanationNote: 'Giải trình', attachedEvidenceIds: ['new'] };
    const tx = {
      supplementRequest: {
        updateMany: async () => ({ count: 1 }),
        findUniqueOrThrow: async () => ({ individualApplicationId: 'app' }),
        count: async ({ where }: any) => {
          assert.deepEqual(where, { individualApplicationId: 'app', stage: 'SCHOOL', status: 'OPEN' });
          return remaining;
        },
      },
      $queryRaw: async () => [{ id: 'app' }],
      individualApplication: { update: async (input: any) => {
        assert.equal(input.where.id, 'app');
        assert.equal(input.data.openSupplementCount, remaining);
        assert.equal(input.data.schoolPreliminaryStatus, remaining ? 'SCHOOL_SUPPLEMENT_REQUESTED' : 'SCHOOL_SUPPLEMENT_RESUBMITTED');
      } },
      supplementResponse: { create: async (input: any) => input.data },
    };
    t.mock.method(repository as any, 'getPrisma', async () => ({ $transaction: (cb: any) => cb(tx) }));
    assert.deepEqual(await repository.createSupplementResponse(data), data);
  });
}
