import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { PrismaClient } from '@prisma/client';
import { dbManager } from '../../src/shared/database/prismaClient';
import { portalState } from '../../src/modules/domainPortal/domainPortal.state';
import { registerIndividualReviewPortalRoutes } from '../../src/modules/domainPortal/domainPortal.individual.review.routes';

test('City listing verifies batch membership without removing individual applications', async t => {
  const app = express();
  registerIndividualReviewPortalRoutes(app);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise(resolve => server.once('listening', resolve));
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/individual/applications';
  const request = (token: string, compact = true) =>
    fetch(url + (compact ? '?view=city-queue' : ''), { headers: { Authorization: 'Bearer ' + token } });
  const records = portalState.individualStaffRecords;
  t.after(() => { portalState.individualStaffRecords = records; });
  for (const role of ['CITY_OFFICER', 'CITY_MANAGER', 'SCHOOL_OFFICER']) {
    portalState.sessions.set(role, { authenticated: true, user: { role } } as never);
    t.after(() => { portalState.sessions.delete(role); });
  }
  const ids = ['official', 'draft', 'wrong-unit', 'old', 'not-sent', 'no-doc', 'stale', 'kt', 'unrelated'];
  portalState.individualStaffRecords = ids.map(applicationId => ({
    applicationId, schoolReviewUnitId: 'unit', currentReviewStage: 'CITY',
    officialSchoolForwarding: { batchId: 'forged' },
  }));
  assert.equal((await request('unknown')).status, 401);
  assert.equal((await request('SCHOOL_OFFICER')).status, 403);
  const data = async (role: string, compact = true) => {
    const res = await request(role, compact);
    assert.equal(res.status, 200);
    const body = await res.json();
    return body.data.filter((r: { applicationId: string }) => ids.includes(r.applicationId));
  };
  const getClient = t.mock.method(dbManager, 'getClient', async () => { throw new Error('offline'); });
  assert.ok((await data('SCHOOL_OFFICER', false)).every((r: any) => r.officialSchoolForwarding === undefined));
  const offline = await data('CITY_OFFICER');
  assert.equal(offline.length, ids.length);
  assert.ok(offline.every((r: any) => r.officialSchoolForwarding === null));

  if (!process.env.UDN_TEST_PG_URL) return;
  const db = new PrismaClient({ datasources: { db: { url: process.env.UDN_TEST_PG_URL } } });
  t.after(() => db.$disconnect());
  await db.$transaction(async tx => {
    await tx.$executeRaw`CREATE TEMP TABLE "AwardSeason" (id text, "isActive" boolean) ON COMMIT DROP`;
    await tx.$executeRaw`CREATE TEMP TABLE "SchoolForwardingBatch" (
      id text, "seasonId" text, "schoolReviewUnitId" text, status text, "submittedAt" timestamp,
      "decisionFileId" text, "decisionFileUrl" text, "selectedApplicationIds" jsonb) ON COMMIT DROP`;
    await tx.$executeRaw`CREATE TEMP TABLE "IndividualApplication" (
      id text, "applicationCode" text, "seasonId" text, "schoolReviewUnitId" text, "forwardingBatchId" text,
      "schoolForwardedAt" timestamp) ON COMMIT DROP`;
    await tx.$executeRaw`INSERT INTO "AwardSeason" VALUES ('now',true),('then',false)`;
    await tx.$executeRaw`INSERT INTO "SchoolForwardingBatch" VALUES
      ('sent','now','unit','FORWARDED',now(),'f','data:application/pdf;base64,JVBERi0x','["id1","stale"]'),
      ('pending','now','unit','DRAFT',now(),'f','blob:old','["draft"]'),
      ('different','now','other','FORWARDED',now(),'f','blob:old','["wrong-unit"]'),
      ('before','then','unit','FORWARDED',now(),'f','blob:old','["old"]'),
      ('missing','now','unit','FORWARDED',null,'f','blob:old','["not-sent"]'),
      ('empty','now','unit','FORWARDED',now(),null,null,'["no-doc"]'),
      ('legacy','now','unit','FORWARDED',now(),'f','blob:old','["kt"]')`;
    await tx.$executeRaw`INSERT INTO "IndividualApplication" VALUES
      ('id1','official','now','unit','sent',now()),('id2','stale','now','unit','other',now()),
      ('id3','unrelated','now','unit','sent',now())`;
    getClient.mock.mockImplementation(async () => tx as PrismaClient);
    for (const role of ['CITY_OFFICER','CITY_MANAGER']) {
      const rows = await data(role, role === 'CITY_OFFICER');
      assert.equal(rows.length, ids.length);
      assert.deepEqual(rows.filter((r: any) => r.officialSchoolForwarding).map((r: any) => [
        r.applicationId, r.officialSchoolForwarding.batchId, r.officialSchoolForwarding.documentAvailable,
      ]), [['official', 'sent', true], ['kt', 'legacy', false]]);
      assert.doesNotMatch(JSON.stringify(rows), /JVBERi0x|blob:old|forged/);
    }
  });
});
