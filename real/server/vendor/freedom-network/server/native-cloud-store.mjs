import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, open, readdir, unlink } from 'node:fs/promises';
import path from 'node:path';

// Storage for the encrypted objects in the PS5's multi-step save transaction.
// The native HTTP adapter will be added after its request/response shapes are
// captured. No caller may supply a filesystem path or a blob identifier.
const TITLE = /^[A-Z0-9_-]{1,32}$/;
const DIR = /^[A-Za-z0-9_.-]{1,64}$/;
const ID = /^[0-9a-f-]{36}$/;
const DATA_REVISION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const STAGE_LIFETIME_MS = 24 * 60 * 60 * 1000;
const STAGES_PER_ACCOUNT = 4;
const STAGES_GLOBAL = 32;

function requireKey(accountId, titleId, dirName, revision) {
  const revisionText = Number.isSafeInteger(revision) && revision >= 0
    ? String(revision) : revision;
  if (!/^[0-9]{1,20}$/.test(String(accountId)) || !TITLE.test(titleId) ||
      !DIR.test(dirName) || dirName === '.' || dirName === '..' ||
      typeof revisionText !== 'string' ||
      !/^(?:0|[1-9][0-9]{0,19})$/.test(revisionText) ||
      BigInt(revisionText) > 18446744073709551615n) {
    throw new Error('Invalid native save key.');
  }
  return revisionText;
}

async function sha256File(file) {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(file)) digest.update(chunk);
  return digest.digest('hex');
}

export async function createNativeCloudStore({ db, dataDir,
  maxBytes = 256 * 1024 ** 2, quotaBytes = 1024 ** 3 } = {}) {
  if (!db || !dataDir || ![maxBytes, quotaBytes].every(Number.isSafeInteger) ||
      maxBytes < 1 || quotaBytes < maxBytes) throw new Error('Invalid native cloud configuration.');
  const root = path.join(dataDir, 'native-cloud');
  await mkdir(root, { recursive: true, mode: 0o700 });
  db.exec(`
    CREATE TABLE IF NOT EXISTS native_cloud_objects (
      accountId TEXT NOT NULL REFERENCES users(accountId),
      titleId TEXT NOT NULL, dirName TEXT NOT NULL, revision TEXT NOT NULL,
      dataRevision TEXT NOT NULL,
      blobId TEXT NOT NULL UNIQUE, size INTEGER NOT NULL CHECK(size > 0),
      sha256 TEXT NOT NULL, createdAt TEXT NOT NULL,
      PRIMARY KEY(accountId,titleId,dirName,revision)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS native_cloud_staging (
      uploadId TEXT PRIMARY KEY, accountId TEXT NOT NULL REFERENCES users(accountId),
      titleId TEXT NOT NULL, dirName TEXT NOT NULL, revision TEXT NOT NULL,
      dataRevision TEXT NOT NULL,
      baseBlobId TEXT,
      expectedSize INTEGER,
      size INTEGER NOT NULL DEFAULT 0, nextPart INTEGER NOT NULL DEFAULT 0,
      createdAt TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS native_cloud_cleanup (blobId TEXT PRIMARY KEY) STRICT;
  `);
  const stageById = db.prepare('SELECT * FROM native_cloud_staging WHERE uploadId=? AND accountId=?');
  const objectByKey = db.prepare(`SELECT * FROM native_cloud_objects
    WHERE accountId=? AND titleId=? AND dirName=? AND revision=?`);
  const listByAccount = db.prepare(`SELECT titleId,dirName,revision,dataRevision,size,sha256,createdAt
    FROM native_cloud_objects WHERE accountId=?
    ORDER BY titleId,dirName,length(revision) DESC,revision DESC`);
  const usage = db.prepare(`SELECT COALESCE(SUM(size),0) AS bytes FROM native_cloud_objects WHERE accountId=?`);
  const stageUsage = db.prepare(`SELECT COUNT(*) AS count,COALESCE(SUM(size),0) AS bytes
    FROM native_cloud_staging WHERE accountId=?`);
  const totalStages = db.prepare('SELECT COUNT(*) AS count FROM native_cloud_staging');
  const staleStages = db.prepare('SELECT uploadId,accountId FROM native_cloud_staging WHERE createdAt<?');
  const insertStage = db.prepare(`INSERT INTO native_cloud_staging
    (uploadId,accountId,titleId,dirName,revision,dataRevision,baseBlobId,expectedSize,createdAt)
    VALUES(?,?,?,?,?,?,?,?,?)`);
  const updateStage = db.prepare(`UPDATE native_cloud_staging SET size=?,nextPart=?
    WHERE uploadId=? AND accountId=? AND size=? AND nextPart=?`);
  const deleteStage = db.prepare('DELETE FROM native_cloud_staging WHERE uploadId=? AND accountId=?');
  const upsert = db.prepare(`INSERT INTO native_cloud_objects
    (accountId,titleId,dirName,revision,dataRevision,blobId,size,sha256,createdAt) VALUES(?,?,?,?,?,?,?,?,?)
    ON CONFLICT(accountId,titleId,dirName,revision) DO UPDATE SET
    dataRevision=excluded.dataRevision,blobId=excluded.blobId,
    size=excluded.size,sha256=excluded.sha256,createdAt=excluded.createdAt`);
  const enqueue = db.prepare('INSERT OR IGNORE INTO native_cloud_cleanup(blobId) VALUES(?)');
  const dequeue = db.prepare('DELETE FROM native_cloud_cleanup WHERE blobId=?');
  const revisionObjects = db.prepare(`SELECT blobId FROM native_cloud_objects
    WHERE accountId=? AND titleId=? AND revision=?`);
  const revisionStages = db.prepare(`SELECT uploadId FROM native_cloud_staging
    WHERE accountId=? AND titleId=? AND revision=?`);
  const deleteRevisionObjects = db.prepare(`DELETE FROM native_cloud_objects
    WHERE accountId=? AND titleId=? AND revision=?`);
  const deleteRevisionStages = db.prepare(`DELETE FROM native_cloud_staging
    WHERE accountId=? AND titleId=? AND revision=?`);
  const busy = new Set();
  const fileFor = id => {
    if (!ID.test(id)) throw new Error('Invalid generated blob ID.');
    return path.join(root, id);
  };
  async function discard(id) {
    try { await unlink(fileFor(id)); }
    catch (error) { if (error.code !== 'ENOENT') return false; }
    dequeue.run(id);
    return true;
  }
  for (const { blobId } of db.prepare('SELECT blobId FROM native_cloud_cleanup').all())
    await discard(blobId);
  // A crash between creating a stage file and inserting its row leaves a
  // generated UUID file outside every table. Age-gate deletion so another
  // server process cannot lose a stage it has just created.
  const referenced = new Set([
    ...db.prepare('SELECT blobId FROM native_cloud_objects').all().map(row => row.blobId),
    ...db.prepare('SELECT uploadId FROM native_cloud_staging').all().map(row => row.uploadId),
    ...db.prepare('SELECT blobId FROM native_cloud_cleanup').all().map(row => row.blobId),
  ]);
  for (const name of await readdir(root)) {
    if (!ID.test(name) || referenced.has(name)) continue;
    const candidate = fileFor(name);
    const info = await lstat(candidate);
    if (info.isFile() && info.mtimeMs < Date.now() - STAGE_LIFETIME_MS)
      await unlink(candidate);
  }
  async function pruneStale() {
    const cutoff = new Date(Date.now() - STAGE_LIFETIME_MS).toISOString();
    for (const { uploadId, accountId } of staleStages.all(cutoff)) {
      if (busy.has(uploadId)) continue;
      db.exec('BEGIN IMMEDIATE');
      try {
        enqueue.run(uploadId);
        deleteStage.run(uploadId, accountId);
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      await discard(uploadId);
    }
  }
  await pruneStale();

  async function begin(accountId, titleId, dirName, revision, expectedSize, dataRevision) {
    const revisionText = requireKey(accountId, titleId, dirName, revision);
    if (typeof dataRevision !== 'string' || !DATA_REVISION.test(dataRevision))
      throw new Error('Invalid native save data revision.');
    if (expectedSize !== undefined &&
        (!Number.isSafeInteger(expectedSize) || expectedSize < 1 || expectedSize > maxBytes))
      throw new Error('Invalid native save size.');
    await pruneStale();
    const uploadId = randomUUID();
    const file = await open(fileFor(uploadId), 'wx', 0o600);
    await file.close();
    try {
      db.exec('BEGIN IMMEDIATE');
      try {
        if (stageUsage.get(String(accountId)).count >= STAGES_PER_ACCOUNT ||
            totalStages.get().count >= STAGES_GLOBAL) throw new Error('Native cloud staging slots are full.');
        const existing = objectByKey.get(String(accountId), titleId, dirName, revisionText);
        insertStage.run(uploadId, String(accountId), titleId, dirName, revisionText, dataRevision,
          existing?.blobId ?? null, expectedSize ?? null, new Date().toISOString());
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    } catch (error) {
      await unlink(fileFor(uploadId));
      throw error;
    }
    return uploadId;
  }

  async function append(accountId, uploadId, partNumber, source, { contentLength, contentMd5 } = {}) {
    if (!ID.test(uploadId) || !Number.isSafeInteger(partNumber) || partNumber < 0 ||
        !Number.isSafeInteger(contentLength) || contentLength < 1 || contentLength > maxBytes ||
        (contentMd5 !== undefined && !/^[A-Za-z0-9+/]{22}==$/.test(contentMd5))) {
      throw new Error('Invalid native save part.');
    }
    if (busy.has(uploadId)) throw new Error('Upload is busy.');
    const stage = stageById.get(uploadId, String(accountId));
    if (!stage || partNumber !== stage.nextPart || stage.size + contentLength > maxBytes ||
        (stage.expectedSize !== null && stage.size + contentLength > stage.expectedSize))
      throw new Error('Upload stage or part sequence is invalid.');
    if (stageUsage.get(String(accountId)).bytes + contentLength > quotaBytes)
      throw new Error('Native cloud staging quota exceeded.');
    busy.add(uploadId);
    let file;
    const md5 = createHash('md5');
    let written = 0;
    try {
      file = await open(fileFor(uploadId), 'r+');
      // A crash after fsync but before the SQLite update may leave extra bytes.
      await file.truncate(stage.size);
      for await (const chunk of source) {
        if (!Buffer.isBuffer(chunk) || written + chunk.length > contentLength)
          throw new Error('Native save part length mismatch.');
        md5.update(chunk);
        let offset = 0;
        while (offset < chunk.length) {
          const result = await file.write(chunk, offset, chunk.length - offset, stage.size + written + offset);
          if (!result.bytesWritten) throw new Error('Native save write stalled.');
          offset += result.bytesWritten;
        }
        written += chunk.length;
      }
      if (written !== contentLength ||
          (contentMd5 !== undefined && md5.digest('base64') !== contentMd5))
        throw new Error('Native save part integrity mismatch.');
      await file.sync();
      db.exec('BEGIN IMMEDIATE');
      try {
        if (stageUsage.get(String(accountId)).bytes + written > quotaBytes)
          throw new Error('Native cloud staging quota exceeded.');
        if (updateStage.run(stage.size + written, partNumber + 1,
            uploadId, String(accountId), stage.size, stage.nextPart).changes !== 1)
          throw new Error('Upload stage changed concurrently.');
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      return { size: stage.size + written, nextPart: partNumber + 1 };
    } catch (error) {
      if (file) {
        await file.truncate(stage.size);
        await file.sync();
      }
      throw error;
    } finally {
      if (file) await file.close();
      busy.delete(uploadId);
    }
  }

  async function commit(accountId, uploadId, expectedSize, expectedParts, onPublish) {
    if (!ID.test(uploadId) || busy.has(uploadId)) throw new Error('Invalid or busy upload.');
    if (onPublish !== undefined && typeof onPublish !== 'function')
      throw new Error('Invalid native save publish hook.');
    const stage = stageById.get(uploadId, String(accountId));
    if (!stage || stage.size < 1 ||
        (stage.expectedSize !== null && stage.size !== stage.expectedSize) ||
        (expectedSize !== undefined && expectedSize !== stage.size) ||
        (expectedParts !== undefined && expectedParts !== stage.nextPart))
      throw new Error('Native save upload is incomplete.');
    busy.add(uploadId);
    try {
      const sha256 = await sha256File(fileFor(uploadId));
      const key = [String(accountId), stage.titleId, stage.dirName, stage.revision];
      db.exec('BEGIN IMMEDIATE');
      let previous;
      try {
        const current = stageById.get(uploadId, String(accountId));
        if (!current || current.size !== stage.size || current.nextPart !== stage.nextPart)
          throw new Error('Upload stage changed before publish.');
        previous = objectByKey.get(...key);
        if ((previous?.blobId ?? null) !== stage.baseBlobId)
          throw new Error('Native save changed during upload.');
        if (usage.get(String(accountId)).bytes - (previous?.size ?? 0) + stage.size > quotaBytes)
          throw new Error('Native cloud quota exceeded.');
        if (previous) enqueue.run(previous.blobId);
        upsert.run(...key, stage.dataRevision, uploadId, stage.size, sha256, new Date().toISOString());
        deleteStage.run(uploadId, String(accountId));
        if (onPublish) onPublish({ titleId: stage.titleId, dirName: stage.dirName,
          revision: stage.revision, dataRevision: stage.dataRevision,
          size: stage.size, sha256 });
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      if (previous) await discard(previous.blobId);
      return { titleId: stage.titleId, dirName: stage.dirName,
        revision: stage.revision, dataRevision: stage.dataRevision,
        size: stage.size, sha256 };
    } finally { busy.delete(uploadId); }
  }

  async function abort(accountId, uploadId) {
    if (!ID.test(uploadId) || busy.has(uploadId)) throw new Error('Invalid or busy upload.');
    db.exec('BEGIN IMMEDIATE');
    try {
      if (deleteStage.run(uploadId, String(accountId)).changes !== 1) {
        db.exec('ROLLBACK');
        return false;
      }
      enqueue.run(uploadId);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    await discard(uploadId);
    return true;
  }

  async function abandonRevision(accountId, titleId, revision, onAbandon) {
    const rev = requireKey(accountId, titleId, 'stage', revision);
    if (typeof onAbandon !== 'function') throw new Error('Title abandon hook required.');
    const key = [String(accountId), titleId, rev];
    let ids;
    db.exec('BEGIN IMMEDIATE');
    try {
      const staged = revisionStages.all(...key);
      if (staged.some(row => busy.has(row.uploadId)))
        throw new Error('Native title upload is busy.');
      ids = [
        ...revisionObjects.all(...key).map(row => row.blobId),
        ...staged.map(row => row.uploadId),
      ];
      // The callback removes only the expired pending title row in the same
      // transaction as its staged and partly published bytes.
      for (const id of ids) enqueue.run(id);
      deleteRevisionObjects.run(...key);
      deleteRevisionStages.run(...key);
      onAbandon();
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    for (const id of ids) await discard(id);
  }

  async function openObject(accountId, titleId, dirName, revision) {
    const revisionText = requireKey(accountId, titleId, dirName, revision);
    const object = objectByKey.get(String(accountId), titleId, dirName, revisionText);
    if (!object) return null;
    const file = await open(fileFor(object.blobId), 'r');
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size !== object.size)
        throw new Error('Published native save size is invalid.');
      const digest = createHash('sha256');
      for await (const chunk of file.createReadStream({
        start: 0, end: object.size - 1, autoClose: false,
      })) digest.update(chunk);
      if (digest.digest('hex') !== object.sha256)
        throw new Error('Published native save integrity check failed.');
      return { ...object, file };
    } catch (error) {
      await file.close();
      throw error;
    }
  }

  return { begin, append, commit, abort, abandonRevision, openObject,
    stage: (accountId, uploadId) => {
      if (!ID.test(uploadId)) return null;
      const row = stageById.get(uploadId, String(accountId));
      return row && { titleId: row.titleId, dirName: row.dirName,
        revision: row.revision, size: row.size, nextPart: row.nextPart,
        expectedSize: row.expectedSize, dataRevision: row.dataRevision };
    },
    list: accountId => listByAccount.all(String(accountId)) };
}
