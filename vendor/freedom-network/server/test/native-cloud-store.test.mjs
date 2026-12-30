import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readdir, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { createNativeCloudStore } from '../native-cloud-store.mjs';
import { startTestServer } from './helpers.mjs';

const one = '1000000000000000001';
const two = '1000000000000000002';
const dataRevision = '00000000-0000-4000-8000-000000000015';
const md5 = bytes => createHash('md5').update(bytes).digest('base64');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

test('native encrypted save stages, verifies, publishes, and isolates accounts', async t => {
  const { db, dataDir } = await startTestServer(t);
  for (const [id, name] of [[one, 'CloudOwner'], [two, 'CloudGuest']])
    db.prepare('INSERT INTO users(accountId,onlineId,lastOnlineDate) VALUES(?,?,?)')
      .run(id, name, new Date().toISOString());
  const store = await createNativeCloudStore({ db, dataDir, maxBytes: 32, quotaBytes: 40 });
  const upload = await store.begin(one, 'PPSA38500', 'sdimg_SLOT0', 7, undefined, dataRevision);
  assert.equal(await store.openObject(one, 'PPSA38500', 'sdimg_SLOT0', 7), null);
  await assert.rejects(store.append(two, upload, 0, [Buffer.from('secret')],
    { contentLength: 6, contentMd5: md5(Buffer.from('secret')) }));
  await assert.rejects(store.commit(two, upload));
  assert.equal(await store.abort(two, upload), false);
  await assert.rejects(store.append(one, upload, 0, [Buffer.from('abc')],
    { contentLength: 3, contentMd5: md5(Buffer.from('wrong')) }));
  assert.equal(db.prepare('SELECT size,nextPart FROM native_cloud_staging WHERE uploadId=?').get(upload).size, 0);
  await store.append(one, upload, 0, [Buffer.from('abc')],
    { contentLength: 3, contentMd5: md5(Buffer.from('abc')) });
  await assert.rejects(store.append(one, upload, 0, [Buffer.from('def')], { contentLength: 3 }));
  await store.append(one, upload, 1, [Buffer.from('def')],
    { contentLength: 3, contentMd5: md5(Buffer.from('def')) });
  await assert.rejects(store.commit(one, upload, 5));
  const published = await store.commit(one, upload, 6);
  assert.deepEqual(published, { titleId: 'PPSA38500', dirName: 'sdimg_SLOT0', revision: '7',
    dataRevision,
    size: 6, sha256: sha256(Buffer.from('abcdef')) });
  assert.deepEqual(store.list(two), []);
  assert.equal(await store.openObject(two, 'PPSA38500', 'sdimg_SLOT0', 7), null);
  const object = await store.openObject(one, 'PPSA38500', 'sdimg_SLOT0', 7);
  try { assert.equal((await object.file.readFile()).toString(), 'abcdef'); }
  finally { await object.file.close(); }
  assert.equal(store.list(one)[0].sha256, sha256(Buffer.from('abcdef')));
  assert.equal((await readdir(path.join(dataDir, 'native-cloud'))).length, 1);
});

test('failed quota publish preserves prior save and staged bytes', async t => {
  const { db, dataDir } = await startTestServer(t);
  db.prepare('INSERT INTO users(accountId,onlineId,lastOnlineDate) VALUES(?,?,?)')
    .run(one, 'QuotaOwner', new Date().toISOString());
  const store = await createNativeCloudStore({ db, dataDir, maxBytes: 16, quotaBytes: 16 });
  const first = await store.begin(one, 'PPSA38500', 'sdimg_SLOT0', 1, undefined, dataRevision);
  await store.append(one, first, 0, [Buffer.from('1234567890')], { contentLength: 10 });
  await store.commit(one, first);
  const second = await store.begin(one, 'PPSA38500', 'sdimg_SLOT1', 1, undefined, dataRevision);
  await store.append(one, second, 0, [Buffer.from('1234567890')], { contentLength: 10 });
  await assert.rejects(store.commit(one, second), /quota/);
  assert.equal(store.list(one).length, 1);
  assert.equal(db.prepare('SELECT size FROM native_cloud_staging WHERE uploadId=?').get(second).size, 10);
  assert.equal(await store.abort(one, second), true);
  assert.equal((await readdir(path.join(dataDir, 'native-cloud'))).length, 1);
  const replacement = await store.begin(one, 'PPSA38500', 'sdimg_SLOT0', 1, undefined, dataRevision);
  await store.append(one, replacement, 0, [Buffer.from('new')], { contentLength: 3 });
  await store.commit(one, replacement);
  assert.equal(store.list(one)[0].size, 3);
  assert.equal((await readdir(path.join(dataDir, 'native-cloud'))).length, 1);
});

test('a damaged published save is rejected before restore', async t => {
  const { db, dataDir } = await startTestServer(t);
  db.prepare('INSERT INTO users(accountId,onlineId,lastOnlineDate) VALUES(?,?,?)')
    .run(one, 'RestoreOwner', new Date().toISOString());
  const store = await createNativeCloudStore({ db, dataDir, maxBytes: 16, quotaBytes: 32 });
  const upload = await store.begin(one, 'PPSA38500', 'sdimg_SLOT0', 1, undefined, dataRevision);
  await store.append(one, upload, 0, [Buffer.from('original')],
    { contentLength: 8, contentMd5: md5(Buffer.from('original')) });
  await store.commit(one, upload);
  const blob = (await readdir(path.join(dataDir, 'native-cloud')))[0];
  await writeFile(path.join(dataDir, 'native-cloud', blob), 'tampered');
  await assert.rejects(store.openObject(one, 'PPSA38500', 'sdimg_SLOT0', 1), /integrity/);
  assert.equal(store.list(one).length, 1);
});

test('concurrent uploads cannot replace a newer published revision', async t => {
  const { db, dataDir } = await startTestServer(t);
  db.prepare('INSERT INTO users(accountId,onlineId,lastOnlineDate) VALUES(?,?,?)')
    .run(one, 'RaceOwner', new Date().toISOString());
  const store = await createNativeCloudStore({ db, dataDir, maxBytes: 16, quotaBytes: 32 });
  const a = await store.begin(one, 'PPSA38500', 'sdimg_SLOT0', 1, undefined, dataRevision);
  const b = await store.begin(one, 'PPSA38500', 'sdimg_SLOT0', 1, undefined, dataRevision);
  await store.append(one, a, 0, [Buffer.from('first')], { contentLength: 5 });
  await store.append(one, b, 0, [Buffer.from('second')], { contentLength: 6 });
  await store.commit(one, a);
  await assert.rejects(store.commit(one, b), /changed during upload/);
  assert.equal(store.list(one)[0].sha256, sha256(Buffer.from('first')));
  await store.abort(one, b);
});

test('abandoned upload stages are bounded and reclaimed on restart', async t => {
  const { db, dataDir } = await startTestServer(t);
  db.prepare('INSERT INTO users(accountId,onlineId,lastOnlineDate) VALUES(?,?,?)')
    .run(one, 'StageOwner', new Date().toISOString());
  const store = await createNativeCloudStore({ db, dataDir, maxBytes: 16, quotaBytes: 32 });
  const stages = [];
  for (let revision = 0; revision < 4; revision++)
    stages.push(await store.begin(one, 'PPSA38500', 'sdimg_SLOT0', revision, undefined, dataRevision));
  await assert.rejects(store.begin(one, 'PPSA38500', 'sdimg_SLOT0', 4, undefined, dataRevision), /slots are full/);
  db.prepare('UPDATE native_cloud_staging SET createdAt=? WHERE uploadId=?')
    .run(new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(), stages[0]);
  const restarted = await createNativeCloudStore({ db, dataDir, maxBytes: 16, quotaBytes: 32 });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM native_cloud_staging').get().n, 3);
  assert.equal((await readdir(path.join(dataDir, 'native-cloud'))).includes(stages[0]), false);
  assert.ok(await restarted.begin(one, 'PPSA38500', 'sdimg_SLOT0', 4, undefined, dataRevision));
});

test('restart removes only old unreferenced staging files', async t => {
  const { db, dataDir } = await startTestServer(t);
  await createNativeCloudStore({ db, dataDir, maxBytes: 16, quotaBytes: 32 });
  const folder = path.join(dataDir, 'native-cloud');
  const oldId = randomUUID();
  const recentId = randomUUID();
  const oldFile = path.join(folder, oldId);
  await writeFile(oldFile, 'orphan');
  await writeFile(path.join(folder, recentId), 'possibly active');
  const oldDate = new Date(Date.now() - 25 * 60 * 60 * 1000);
  await utimes(oldFile, oldDate, oldDate);
  await createNativeCloudStore({ db, dataDir, maxBytes: 16, quotaBytes: 32 });
  const files = await readdir(folder);
  assert.equal(files.includes(oldId), false);
  assert.equal(files.includes(recentId), true);
});
