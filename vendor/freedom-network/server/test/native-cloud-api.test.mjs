import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { createNativeCloudApi } from '../native-cloud-api.mjs';
import { createNativeCloudStore } from '../native-cloud-store.mjs';
import { createNativeCloudTitleStore } from '../native-cloud-title.mjs';
import { startTestServer } from './helpers.mjs';

test('native begin/continue/end HTTP sequence publishes verified bytes for one account', async t => {
  const { db, dataDir } = await startTestServer(t);
  for (const [id, name] of [['1000000000000000001', 'UploadOne'],
                            ['1000000000000000002', 'UploadTwo']])
    db.prepare('INSERT INTO users(accountId,onlineId,lastOnlineDate) VALUES(?,?,?)')
      .run(id, name, new Date().toISOString());
  const store = await createNativeCloudStore({ db, dataDir, maxBytes: 32, quotaBytes: 64 });
  const titleSync = createNativeCloudTitleStore({ db });
  const handle = createNativeCloudApi({ store, titleSync });
  const server = createServer((req, res) => {
    const account = req.headers['x-test-account'];
    handle(req, res, req.url, account).catch(error => {
      if (res.headersSent) return res.destroy(error);
      res.writeHead(error.status || 500, { 'Content-Length': '0' });
      res.end();
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}` +
    '/v1/users/me/apps/PPSA38500/dir/sdimg_SLOT0/sync/1/data';
  const call = (account, method, headers = {}, body) => fetch(url, {
    method, headers: { 'X-Test-Account': account, ...headers }, body,
  });
  const owner = '1000000000000000001';
  const guest = '1000000000000000002';
  const dataRevision = '00000000-0000-4000-8000-000000000015';
  titleSync.begin(owner, 'PPSA38500', '0', {
    lineageId: '00000000-0000-4000-8000-000000000016',
    saveDateTime: '2026-12-21T00:00:00Z',
    uploadDataList: [{ dirName: 'sdimg_SLOT0', contentType: 'application/octet-stream',
      revision: dataRevision, fullSize: 6 }], deleteDataList: [],
  });
  assert.equal((await call(guest, 'GET')).status, 404);
  assert.equal((await call(owner, 'PUT', {
    'X-Psn-Partial-Upload': 'begin', 'X-Psn-Full-Binary-Content-Length': '7',
    'X-Psn-Save-Data-Revision': dataRevision,
  })).status, 409);
  const begun = await call(owner, 'PUT', {
    'X-Psn-Partial-Upload': 'begin', 'X-Psn-Full-Binary-Content-Length': '6',
    'X-Psn-Save-Data-Revision': dataRevision,
  });
  assert.equal(begun.status, 200);
  const id = begun.headers.get('x-psn-partial-upload-id');
  assert.match(id, /^[0-9a-f-]{36}$/);
  const partsUrl = url + '/parts';
  assert.equal((await fetch(partsUrl, { headers: {
    'X-Test-Account': guest, 'X-Psn-Partial-Upload-Id': id,
  } })).status, 404);
  assert.equal((await fetch(partsUrl, { headers: {
    'X-Test-Account': owner,
    'X-Psn-Partial-Upload-Id': '00000000-0000-4000-8000-000000000016',
  } })).status, 404);
  assert.equal((await fetch(partsUrl, { headers: {
    'X-Test-Account': owner, 'X-Psn-Partial-Upload-Id': id,
  } })).status, 501);
  assert.equal(begun.headers.get('x-psn-minimum-binary-content-length'), '5242880');
  const bytes = Buffer.from('abcdef');
  const partHeaders = {
    'X-Psn-Partial-Upload': 'continue', 'X-Psn-Partial-Upload-Id': id,
    'X-Psn-Part-Number': '1', 'X-Psn-Binary-Content-Length': String(bytes.length),
    'X-Psn-Save-Data-Revision': dataRevision,
    'Content-MD5': createHash('md5').update(bytes).digest('base64'),
  };
  assert.equal((await call(guest, 'PUT', partHeaders, bytes)).status, 409);
  assert.equal((await fetch(url.replace('sdimg_SLOT0', 'sdimg_SLOT1'), {
    method: 'PUT', headers: { 'X-Test-Account': owner, ...partHeaders }, body: bytes,
  })).status, 409);
  const noMd5 = { ...partHeaders };
  delete noMd5['Content-MD5'];
  assert.equal((await call(owner, 'PUT', noMd5, bytes)).status, 400);
  assert.equal((await call(owner, 'PUT', {
    ...partHeaders, 'X-Psn-Save-Data-Revision': '00000000-0000-4000-8000-000000000016',
  }, bytes)).status, 409);
  assert.equal((await call(owner, 'PUT', partHeaders, bytes)).status, 200);
  assert.equal((await call(owner, 'PUT', {
    'X-Psn-Partial-Upload': 'end', 'X-Psn-Partial-Upload-Id': id,
    'X-Psn-Save-Data-Revision': dataRevision,
    'X-Psn-Total-Part-Count': '2',
  })).status, 409);
  assert.equal((await call(owner, 'PUT', {
    'X-Psn-Partial-Upload': 'end', 'X-Psn-Partial-Upload-Id': id,
    'X-Psn-Save-Data-Revision': dataRevision,
    'X-Psn-Total-Part-Count': '1',
  })).status, 200);
  assert.equal(titleSync.latest(owner, 'PPSA38500').completed, 1);
  assert.equal((await call(guest, 'GET')).status, 404);
  const entire = await call(owner, 'GET');
  assert.equal(entire.status, 200);
  assert.deepEqual(Buffer.from(await entire.arrayBuffer()), bytes);
  const range = await call(owner, 'GET', { Range: 'bytes=2-' });
  assert.equal(range.status, 206);
  assert.equal(range.headers.get('content-range'), 'bytes 2-5/6');
  assert.equal(await range.text(), 'cdef');
});

test('native multipart upload restores bytes across a five MiB range boundary', async t => {
  const { db, dataDir } = await startTestServer(t);
  const owner = '1000000000000000001';
  db.prepare('INSERT INTO users(accountId,onlineId,lastOnlineDate) VALUES(?,?,?)')
    .run(owner, 'LargeSave', new Date().toISOString());
  const store = await createNativeCloudStore({ db, dataDir,
    maxBytes: 16 * 1024 * 1024, quotaBytes: 32 * 1024 * 1024 });
  const titleSync = createNativeCloudTitleStore({ db });
  const dataRevision = '00000000-0000-4000-8000-000000000015';
  const chunkSize = 5 * 1024 * 1024;
  const bytes = Buffer.alloc(chunkSize * 2 + 123);
  for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
  titleSync.begin(owner, 'PPSA38500', '0', {
    lineageId: '00000000-0000-4000-8000-000000000016',
    saveDateTime: '2026-12-21T00:00:00Z',
    uploadDataList: [{ dirName: 'SAVEDATAPlayer',
      contentType: 'application/octet-stream', revision: dataRevision,
      fullSize: bytes.length }], deleteDataList: [],
  });
  const handle = createNativeCloudApi({ store, titleSync });
  const server = createServer((req, res) => {
    handle(req, res, req.url, req.headers['x-test-account']).catch(error => {
      if (res.headersSent) return res.destroy(error);
      res.writeHead(error.status || 500, { 'Content-Length': '0' });
      res.end();
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}` +
    '/v1/users/me/apps/PPSA38500/dir/SAVEDATAPlayer/sync/1/data';
  const call = (method, headers = {}, body) => fetch(url, {
    method, headers: { 'X-Test-Account': owner, ...headers }, body,
  });
  const begun = await call('PUT', {
    'X-Psn-Partial-Upload': 'begin',
    'X-Psn-Full-Binary-Content-Length': String(bytes.length),
    'X-Psn-Save-Data-Revision': dataRevision,
  });
  assert.equal(begun.status, 200);
  const id = begun.headers.get('x-psn-partial-upload-id');
  for (let part = 0; part < 3; part++) {
    const slice = bytes.subarray(part * chunkSize, Math.min(bytes.length, (part + 1) * chunkSize));
    const response = await call('PUT', {
      'X-Psn-Partial-Upload': 'continue', 'X-Psn-Partial-Upload-Id': id,
      'X-Psn-Part-Number': String(part + 1),
      'X-Psn-Binary-Content-Length': String(slice.length),
      'X-Psn-Save-Data-Revision': dataRevision,
      'Content-MD5': createHash('md5').update(slice).digest('base64'),
    }, slice);
    assert.equal(response.status, 200);
  }
  assert.equal((await call('GET')).status, 404);
  assert.equal((await call('PUT', {
    'X-Psn-Partial-Upload': 'end', 'X-Psn-Partial-Upload-Id': id,
    'X-Psn-Save-Data-Revision': dataRevision,
    'X-Psn-Total-Part-Count': '3',
  })).status, 200);
  const full = await call('GET');
  assert.equal(full.status, 200);
  assert.deepEqual(Buffer.from(await full.arrayBuffer()), bytes);
  const start = chunkSize - 11, end = chunkSize + 11;
  const ranged = await call('GET', { Range: `bytes=${start}-${end}` });
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers.get('content-range'), `bytes ${start}-${end}/${bytes.length}`);
  assert.deepEqual(Buffer.from(await ranged.arrayBuffer()), bytes.subarray(start, end + 1));
});
