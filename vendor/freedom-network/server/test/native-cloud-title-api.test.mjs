import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { createNativeCloudTitleApi } from '../native-cloud-title-api.mjs';
import { createNativeCloudTitleStore } from '../native-cloud-title.mjs';
import { createNativeCloudStore } from '../native-cloud-store.mjs';
import { startTestServer } from './helpers.mjs';

test('candidate native title begin accepts bound account and reserves a sync revision', async t => {
  const { db, dataDir } = await startTestServer(t);
  const owner = '1000000000000000001';
  db.prepare('INSERT INTO users(accountId,onlineId,lastOnlineDate) VALUES(?,?,?)')
    .run(owner, 'SyncOwner', new Date().toISOString());
  const titleSync = createNativeCloudTitleStore({ db });
  const store = await createNativeCloudStore({ db, dataDir });
  const handle = createNativeCloudTitleApi({ titleSync, store });
  const server = createServer((req, res) => {
    handle(req, res, req.url, req.headers['x-test-account']).catch(error => {
      res.writeHead(error.status || 500, { 'Content-Length': '0' });
      res.end();
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/v1/users/me/apps/PPSA38500`;
  const body = JSON.stringify({
    lineageId: '00000000-0000-4000-8000-000000000015',
    saveDateTime: '2026-12-21T00:00:00Z',
    uploadDataList: [{ dirName: 'SLOT0', contentType: 'application/octet-stream',
      revision: '00000000-0000-4000-8000-000000000016', fullSize: 6 }],
    deleteDataList: [],
  });
  const call = (account, operation = 'begin', base = '0') => fetch(url, {
    method: 'PUT', headers: {
      'Content-Type': 'application/json',
      'X-Psn-Sync-Operation': operation, 'X-Psn-Sync-Revision': base,
      ...(account ? { 'X-Test-Account': account } : {}),
    }, body,
  });
  assert.equal((await call(undefined)).status, 401);
  assert.equal((await call(owner, 'preserve')).status, 501);
  // One above UINT64_MAX: this is a numeric boundary, not an account ID.
  assert.equal((await call(owner, 'begin', '18446744073709551616')).status, 400);
  const begun = await call(owner);
  assert.equal(begun.status, 200);
  assert.deepEqual(await begun.json(), { syncRevision: 1 });
  assert.equal((await call(owner)).status, 200);
  assert.equal(titleSync.latest(owner, 'PPSA38500'), null);
});
