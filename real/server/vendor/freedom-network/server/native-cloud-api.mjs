import { pipeline } from 'node:stream/promises';
import { HttpError } from './http.mjs';

// FW 13.60 SceSaveDataWebApi2 multipart data route. Keep this adapter
// unmounted until the Settings wire exchange confirms response status codes.
const DATA_PATH = /^\/v1\/users\/me\/apps\/([A-Z0-9_-]{1,32})\/dir\/([A-Za-z0-9_.-]{1,64})\/sync\/([0-9]{1,20})\/data(\/parts)?$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CHUNK = 5 * 1024 * 1024;

function decimal(value, label, minimum = 0) {
  if (typeof value !== 'string' || !/^(?:0|[1-9][0-9]*)$/.test(value))
    throw new HttpError(400, `Invalid ${label}.`);
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < minimum) throw new HttpError(400, `Invalid ${label}.`);
  return number;
}

function unsignedLong(value) {
  if (typeof value !== 'string' || !/^(?:0|[1-9][0-9]{0,19})$/.test(value) ||
      BigInt(value) > 18446744073709551615n)
    throw new HttpError(400, 'Invalid save revision.');
  return value;
}

function uploadId(req) {
  const id = req.headers['x-psn-partial-upload-id'];
  if (typeof id !== 'string' || !UUID.test(id)) throw new HttpError(400, 'Invalid upload ID.');
  return id;
}

function dataRevision(req) {
  const value = req.headers['x-psn-save-data-revision'];
  if (typeof value !== 'string' || !UUID.test(value))
    throw new HttpError(400, 'Invalid save data revision.');
  return value;
}

function empty(res, headers = {}) {
  res.writeHead(200, { 'Content-Length': '0', ...headers });
  res.end();
}

export function createNativeCloudApi({ store, titleSync }) {
  if (!store || !titleSync) throw new Error('Native cloud store and title sync required.');
  return async function handle(req, res, pathname, accountId) {
    if (!/^[0-9]{1,20}$/.test(String(accountId))) throw new HttpError(401, 'Bound console required.');
    const match = DATA_PATH.exec(pathname);
    if (!match) throw new HttpError(404, 'Native save route not found.');
    const [, titleId, dirName] = match;
    const revision = unsignedLong(match[3]);

    if (match[4]) {
      if (req.method !== 'GET') throw new HttpError(405, 'Use GET for save parts.');
      const stage = store.stage(accountId, uploadId(req));
      if (!stage || stage.titleId !== titleId || stage.dirName !== dirName ||
          stage.revision !== revision)
        throw new HttpError(404, 'Save parts not found.');
      // ShellCore has a confirmed 404-as-empty path, but the successful
      // parts JSON shape is still unknown. Never imply a resumed upload is
      // empty and make its next numbered part fail or corrupt the sequence.
      throw new HttpError(501, 'Save parts response is not implemented.');
    }

    if (req.method === 'GET') {
      if (!titleSync.readable(accountId, titleId, revision))
        throw new HttpError(404, 'Save data not found.');
      const object = await store.openObject(accountId, titleId, dirName, revision);
      if (!object) throw new HttpError(404, 'Save data not found.');
      let start = 0;
      let end = object.size - 1;
      let status = 200;
      try {
        if (req.headers.range !== undefined) {
          const range = /^bytes=([0-9]+)-([0-9]*)$/.exec(req.headers.range);
          if (!range) throw new HttpError(416, 'Invalid save range.');
          start = decimal(range[1], 'save range');
          if (range[2]) end = decimal(range[2], 'save range');
          if (start >= object.size || end < start || end >= object.size)
            throw new HttpError(416, 'Save range outside file.');
          status = 206;
        }
        res.writeHead(status, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(end - start + 1),
          'Accept-Ranges': 'bytes',
          ...(status === 206 ? { 'Content-Range': `bytes ${start}-${end}/${object.size}` } : {}),
        });
        await pipeline(object.file.createReadStream({ start, end, autoClose: false }), res);
      } finally { await object.file.close(); }
      return;
    }
    if (req.method !== 'PUT') throw new HttpError(405, 'Use GET or PUT for save data.');
    const phase = req.headers['x-psn-partial-upload'];
    const boundUploadId = () => {
      const id = uploadId(req);
      const stage = store.stage(accountId, id);
      if (!stage || stage.titleId !== titleId || stage.dirName !== dirName ||
          stage.revision !== revision || stage.dataRevision !== dataRevision(req))
        throw new HttpError(409, 'Upload does not match this save.');
      return id;
    };
    if (phase === 'begin') {
      const total = decimal(req.headers['x-psn-full-binary-content-length'], 'save length', 1);
      if (total > 256 * 1024 ** 2) throw new HttpError(413, 'Save too large.');
      const dataRev = dataRevision(req);
      if (!titleSync.expected(accountId, titleId, revision, dirName, dataRev, total))
        throw new HttpError(409, 'Save is not listed in the title sync.');
      const id = await store.begin(accountId, titleId, dirName, revision, total,
        dataRev);
      return empty(res, {
        'X-Psn-Partial-Upload-Id': id,
        'X-Psn-Minimum-Binary-Content-Length': String(CHUNK),
        'X-Psn-Maximum-Binary-Content-Length': String(CHUNK),
      });
    }
    if (phase === 'continue') {
      const id = boundUploadId();
      const part = decimal(req.headers['x-psn-part-number'], 'part number', 1);
      const size = decimal(req.headers['x-psn-binary-content-length'], 'part length', 1);
      const contentMd5 = req.headers['content-md5'];
      if (typeof contentMd5 !== 'string' || !/^[A-Za-z0-9+/]{22}==$/.test(contentMd5))
        throw new HttpError(400, 'Part MD5 is required.');
      if (size > CHUNK || Number(req.headers['content-length']) !== size)
        throw new HttpError(400, 'Part length mismatch.');
      try {
        await store.append(accountId, id, part - 1, req,
          { contentLength: size, contentMd5 });
      } catch (error) {
        if (!req.complete) res.setHeader('Connection', 'close');
        throw new HttpError(/quota|too large/i.test(error.message) ? 413 : 409, error.message);
      }
      return empty(res);
    }
    if (phase === 'end') {
      const id = boundUploadId();
      const parts = decimal(req.headers['x-psn-total-part-count'], 'part count', 1);
      try { await store.commit(accountId, id, undefined, parts,
        object => titleSync.uploadedInTransaction(accountId, titleId, revision,
          dirName, object.dataRevision, object.size)); }
      catch (error) { throw new HttpError(/quota/i.test(error.message) ? 413 : 409, error.message); }
      return empty(res);
    }
    if (phase === 'abort') {
      await store.abort(accountId, boundUploadId());
      return empty(res);
    }
    throw new HttpError(400, 'Unknown partial upload phase.');
  };
}
