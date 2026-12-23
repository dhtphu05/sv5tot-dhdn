import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resetExecutionModeOverride, setExecutionMode } from '../shared/config/executionMode';
import { saveEvidenceFile } from '../staff/demoEvidenceStorage';

for (const [applicationId, reqId] of [['COL-confirm', 'TT01'], ['CCT-confirm', 'WB03']]) {
  test(`${reqId} must confirm file indexing on direct upload and fallback before updating the draft`, async (t) => {
    setExecutionMode('BACKEND');
    t.after(resetExecutionModeOverride);
    const meta = { ownerTrack: 'COLLECTIVE' as const, applicationId, reqId };
    const file = new Blob(['%PDF-1.7'], { type: 'application/pdf' });
    const save = () => saveEvidenceFile('attachment', file, 'test.pdf', 'pdf', meta);
    let fallback = false;
    let mismatch = true;
    let indexed = 0;
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      if (url.endsWith('/upload-intent')) return fallback
        ? Response.json({ success: false }, { status: 503 })
        : Response.json({ success: true, data: { uploadUrl: 'https://example.invalid/file', evidenceObjectId: 'remote' } });
      if (init.method === 'PUT') return new Response(null, { status: 200 });
      if (url.endsWith('/finalize')) return Response.json({ success: true, data: { evidence: {
        id: 'remote', objectKey: 'file-key', bucketName: 'bucket', scanStatus: 'CLEAN', isFinalized: true,
      } } });
      assert.ok(url.endsWith('/portal/evidence/upload'));
      const data = JSON.parse(String(init.body));
      assert.equal(Boolean(data.base64Content), fallback);
      indexed++;
      if (mismatch) data.requirementOrCriterionId = 'other';
      return Response.json({ success: true, data });
    });
    for (fallback of [false, true]) {
      mismatch = true;
      await assert.rejects(save(), /xác nhận/);
      mismatch = false;
      await save();
    }
    assert.equal(indexed, 4);
  });
}
