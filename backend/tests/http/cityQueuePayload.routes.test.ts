import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { once } from 'node:events';
import { it } from 'node:test';
import express from 'express';
import { registerIndividualReviewPortalRoutes } from '../../src/modules/domainPortal/domainPortal.individual.review.routes';
import { portalState } from '../../src/modules/domainPortal/domainPortal.state';

it('loads small rows for 212 City dossiers and retrieves the complete workspace on demand', async (test) => {
  const documentUrl = `data:application/pdf;base64,${'A'.repeat(64_000)}`;
  const token = randomUUID();
  const sessionUser = {
    id: 'local-city-reviewer',
    fullName: 'Cán bộ kiểm thử',
    email: 'city-reviewer@example.invalid',
    role: 'CITY_OFFICER',
    roleLabel: 'Cán bộ ĐHĐN',
  };
  portalState.sessions.set(token, { authenticated: true, mode: 'BACKEND', token, accountType: 'STAFF', user: sessionUser });
  const records = Array.from({ length: 212 }, (_, index) => {
    const applicationId = `APP-2026-DN-AUDIT${index}`;
    portalState.studentApplications[applicationId] = {
      applicationId,
      status: 'under_review',
      pendingRevision: { note: 'unsubmitted student revision' },
      schoolPreliminaryStatus: 'forwarded_to_city',
      criteria: [{ id: 'academic', declarations: [{ id: 'decl-1' }] }],
    };
    return {
      applicationId,
      student: { fullName: 'Sinh viên kiểm thử', studentCode: String(index), email: 'student@example.invalid' },
      institution: { id: 'inst-dut', officialName: 'Trường Đại học Bách khoa – ĐHĐN' },
      schoolReviewUnitId: 'unit-dut',
      schoolPreliminaryStatus: 'forwarded_to_city',
      currentReviewStage: 'CITY',
      criteriaReview: [{ criterionId: 'academic', status: 'reviewed', declaredCount: 1, evidenceCount: 1 }],
      workspaceState: { applicationId, reviewStage: 'CITY', scopeRecords: { 'decl-1': { status: 'suitable' } } },
      schoolReviewSummary: {
        isForwardedToCity: true,
        decisionDocumentMetadata: { decisionNumber: '12/QĐ', fileName: 'Quyết định.pdf', fileUrl: documentUrl },
      },
    };
  });
  portalState.individualStaffRecords.push(...records);
  test.after(() => {
    const ids = new Set(records.map((record) => record.applicationId));
    portalState.individualStaffRecords = portalState.individualStaffRecords.filter((record) => !ids.has(record.applicationId));
    for (const id of ids) delete portalState.studentApplications[id];
    portalState.sessions.delete(token);
  });

  const app = express();
  const router = express.Router();
  registerIndividualReviewPortalRoutes(router);
  app.use(router);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  test.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/individual/applications`;
  const headers = { Authorization: `Bearer ${token}` };

  const unauthorized = await fetch(`${base}?view=city-queue`);
  assert.equal(unauthorized.status, 401);

  const queue = await fetch(`${base}?view=city-queue`, { headers });
  assert.equal(queue.status, 200);
  const body = await queue.text();
  const { data, count } = JSON.parse(body);
  assert.equal(count, 212);
  assert.equal(data.length, count);
  assert.ok(Buffer.byteLength(body) < 500_000, 'City queue must not send dossier-sized responses');
  assert.doesNotMatch(body, /data:application\/pdf;base64/);
  assert.equal(data[0].studentApplication, undefined);
  assert.equal(data[0].workspaceState, undefined);
  assert.equal(data[0].criteriaReview[0].status, 'reviewed');
  assert.equal(data[0].schoolReviewSummary.decisionDocumentMetadata.decisionNumber, '12/QĐ');
  assert.equal(data[0].schoolReviewSummary.isForwardedToCity, true);
  assert.equal(queue.headers.get('cache-control'), 'private, no-store');

  const full = await fetch(base, { headers });
  assert.equal(full.status, 200);
  const fullBody = await full.text();
  assert.equal(JSON.parse(fullBody).data[0].studentApplication.pendingRevision, undefined);
  const fullBytes = Buffer.byteLength(fullBody);
  test.diagnostic(`City list payload (212 dossiers): ${fullBytes} → ${Buffer.byteLength(body)} bytes`);
  assert.ok(fullBytes > 12_000_000);

  const detailUrl = `${base}/${records[0].applicationId}/review-workspace?view=city-queue`;
  assert.equal((await fetch(detailUrl)).status, 401);
  const detail = await fetch(detailUrl, { headers });
  assert.equal(detail.status, 200);
  const { data: workspace } = await detail.json();
  assert.equal(workspace.record.schoolReviewSummary.decisionDocumentMetadata.fileUrl, documentUrl);
  assert.equal(workspace.studentApplication.pendingRevision, undefined);
  assert.equal(workspace.studentApplication.criteria[0].id, 'academic');
  assert.equal(workspace.workspace.scopeRecords['decl-1'].status, 'suitable');
});
