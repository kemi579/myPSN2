import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { createNativeCloudTitleStore } from '../native-cloud-title.mjs';
import { createNativeCloudStore } from '../native-cloud-store.mjs';
import { startTestServer } from './helpers.mjs';

const owner = '1000000000000000001';
const other = '1000000000000000002';
const lineageId = '00000000-0000-4000-8000-000000000015';
const revisionA = '00000000-0000-4000-8000-000000000016';
const revisionB = '00000000-0000-4000-8000-000000000017';
const item = (dirName, revision, fullSize) => ({
  dirName, revision, fullSize, contentType: 'application/octet-stream',
});

test('native title sync binds each upload and publishes only after all data completes', async t => {
  const { db } = await startTestServer(t);
  const add = db.prepare('INSERT INTO users(accountId,onlineId,lastOnlineDate) VALUES(?,?,?)');
  add.run(owner, 'SyncOwner', new Date().toISOString());
  add.run(other, 'SyncOther', new Date().toISOString());
  const title = createNativeCloudTitleStore({ db });
  const body = { lineageId, saveDateTime: '2026-12-21T00:00:00Z',
    uploadDataList: [item('SLOT0', revisionA, 6), item('SLOT1', revisionB, 8)],
    deleteDataList: [] };
  assert.equal(title.begin(owner, 'PPSA38500', '0', body), '1');
  assert.equal(title.begin(owner, 'PPSA38500', '0', body), '1');
  assert.equal(title.latest(owner, 'PPSA38500'), null);
  assert.equal(title.readable(owner, 'PPSA38500', '1'), false);
  assert.equal(title.expected(owner, 'PPSA38500', '1', 'SLOT0', revisionA, 6), true);
  assert.equal(title.expected(other, 'PPSA38500', '1', 'SLOT0', revisionA, 6), false);
  assert.equal(title.expected(owner, 'PPSA38500', '1', 'SLOT0', revisionB, 6), false);
  assert.equal(title.expected(owner, 'PPSA38500', '1', 'SLOT0', revisionA, 7), false);
  assert.throws(() => title.begin(owner, 'PPSA38500', '0', {
    ...body, saveDateTime: '2026-12-21T00:01:00Z',
  }), /different/);
  assert.equal(title.uploaded(owner, 'PPSA38500', '1', 'SLOT0', revisionA, 6), false);
  assert.equal(title.latest(owner, 'PPSA38500'), null);
  assert.equal(title.readable(owner, 'PPSA38500', '1'), false);
  assert.throws(() => title.uploaded(other, 'PPSA38500', '1', 'SLOT1', revisionB, 8));
  assert.equal(title.uploaded(owner, 'PPSA38500', '1', 'SLOT1', revisionB, 8), true);
  assert.equal(title.latest(owner, 'PPSA38500').syncRevision, '1');
  assert.equal(title.readable(owner, 'PPSA38500', '1'), true);
  assert.equal(title.readable(other, 'PPSA38500', '1'), false);
  assert.equal(title.expected(owner, 'PPSA38500', '1', 'SLOT0', revisionA, 6), false);
  assert.throws(() => title.begin(owner, 'PPSA38500', '0', body), /conflict/);
  const next = { ...body, saveDateTime: '2026-12-21T01:00:00Z',
    uploadDataList: [item('SLOT0', revisionB, 9)] };
  assert.equal(title.begin(owner, 'PPSA38500', '1', next), '2');
  assert.equal(title.begin(other, 'PPSA38500', '0', next), '1');
});

test('native title sync rejects duplicate or deletion descriptors before allocation', async t => {
  const { db } = await startTestServer(t);
  db.prepare('INSERT INTO users(accountId,onlineId,lastOnlineDate) VALUES(?,?,?)')
    .run(owner, 'SyncOwner', new Date().toISOString());
  const title = createNativeCloudTitleStore({ db });
  const base = { lineageId, saveDateTime: '2026-12-21T00:00:00Z', deleteDataList: [] };
  assert.throws(() => title.begin(owner, 'PPSA38500', '0', {
    ...base, uploadDataList: [item('SLOT0', revisionA, 6), item('SLOT0', revisionB, 8)],
  }), /Duplicate/);
  assert.throws(() => title.begin(owner, 'PPSA38500', '0', {
    ...base, uploadDataList: [], deleteDataList: [item('SLOT0', revisionA, 0)],
  }), /deletion/);
  assert.equal(title.latest(owner, 'PPSA38500'), null);
});

test('expired partial title frees its staged and published bytes before a retry', async t => {
  const { db, dataDir } = await startTestServer(t);
  db.prepare('INSERT INTO users(accountId,onlineId,lastOnlineDate) VALUES(?,?,?)')
    .run(owner, 'SyncOwner', new Date().toISOString());
  const store = await createNativeCloudStore({ db, dataDir, maxBytes: 16, quotaBytes: 32 });
  const title = createNativeCloudTitleStore({ db });
  const body = { lineageId, saveDateTime: '2026-12-21T00:00:00Z',
    uploadDataList: [item('SLOT0', revisionA, 6), item('SLOT1', revisionB, 8)],
    deleteDataList: [] };
  assert.equal(title.begin(owner, 'PPSA38500', '0', body), '1');
  const published = await store.begin(owner, 'PPSA38500', 'SLOT0', '1', 6, revisionA);
  await store.append(owner, published, 0, [Buffer.from('abcdef')], { contentLength: 6 });
  await store.commit(owner, published, 6, 1, object =>
    title.uploadedInTransaction(owner, 'PPSA38500', '1', 'SLOT0', object.dataRevision, object.size));
  const staged = await store.begin(owner, 'PPSA38500', 'SLOT1', '1', 8, revisionB);
  await store.append(owner, staged, 0, [Buffer.from('1234')], { contentLength: 4 });
  db.prepare('UPDATE native_cloud_title_sync SET createdAt=? WHERE accountId=? AND titleId=?')
    .run(new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(), owner, 'PPSA38500');
  await title.pruneExpired(store, owner, 'PPSA38500');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM native_cloud_title_sync').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM native_cloud_staging').get().n, 0);
  assert.deepEqual(store.list(owner), []);
  assert.deepEqual(await readdir(path.join(dataDir, 'native-cloud')), []);
  assert.equal(title.begin(owner, 'PPSA38500', '0', {
    ...body, saveDateTime: '2026-12-22T00:00:00Z',
  }), '1');
});
