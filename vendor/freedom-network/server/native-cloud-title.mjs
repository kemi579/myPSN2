// Isolated FW 13.60 title-sync transaction state. The native HTTP response
// still needs a console wire trace before this module is mounted.
const TITLE = /^[A-Z0-9_-]{1,32}$/;
const DIR = /^[A-Za-z0-9_.-]{1,64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DECIMAL = /^(?:0|[1-9][0-9]{0,19})$/;
const MAX_REVISION = 18446744073709551615n;
const MAX_OBJECT = 256 * 1024 ** 2;
const PENDING_LIFETIME_MS = 24 * 60 * 60 * 1000;

function revision(value) {
  if (typeof value !== 'string' || !DECIMAL.test(value) || BigInt(value) > MAX_REVISION)
    throw new Error('Invalid title sync revision.');
  return value;
}

function descriptor(value, allowEmpty) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      typeof value.dirName !== 'string' || !DIR.test(value.dirName) ||
      value.dirName === '.' || value.dirName === '..' ||
      value.contentType !== 'application/octet-stream' ||
      typeof value.revision !== 'string' || !UUID.test(value.revision) ||
      !Number.isSafeInteger(value.fullSize) || value.fullSize < (allowEmpty ? 0 : 1) ||
      value.fullSize > MAX_OBJECT ||
      (value.appTitleId !== undefined &&
       (typeof value.appTitleId !== 'string' || !TITLE.test(value.appTitleId))))
    throw new Error('Invalid title sync descriptor.');
  return {
    dirName: value.dirName, contentType: value.contentType,
    revision: value.revision, fullSize: value.fullSize,
    ...(value.appTitleId === undefined ? {} : { appTitleId: value.appTitleId }),
  };
}

export function createNativeCloudTitleStore({ db }) {
  if (!db) throw new Error('Native cloud database required.');
  db.exec(`CREATE TABLE IF NOT EXISTS native_cloud_title_sync (
    accountId TEXT NOT NULL REFERENCES users(accountId),
    titleId TEXT NOT NULL, baseRevision TEXT NOT NULL,
    syncRevision TEXT NOT NULL, lineageId TEXT NOT NULL,
    saveDateTime TEXT NOT NULL, uploadList TEXT NOT NULL,
    uploadedList TEXT NOT NULL, completed INTEGER NOT NULL CHECK(completed IN (0,1)),
    createdAt TEXT NOT NULL,
    PRIMARY KEY(accountId,titleId,syncRevision)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS native_cloud_title_pending_age
    ON native_cloud_title_sync(completed,createdAt);`);
  const latest = db.prepare(`SELECT * FROM native_cloud_title_sync
    WHERE accountId=? AND titleId=? AND completed=1
    ORDER BY length(syncRevision) DESC,syncRevision DESC LIMIT 1`);
  const pending = db.prepare(`SELECT * FROM native_cloud_title_sync
    WHERE accountId=? AND titleId=? AND completed=0 LIMIT 1`);
  const byRevision = db.prepare(`SELECT * FROM native_cloud_title_sync
    WHERE accountId=? AND titleId=? AND syncRevision=?`);
  const insert = db.prepare(`INSERT INTO native_cloud_title_sync
    (accountId,titleId,baseRevision,syncRevision,lineageId,saveDateTime,
     uploadList,uploadedList,completed,createdAt) VALUES(?,?,?,?,?,?,?,?,?,?)`);
  const mark = db.prepare(`UPDATE native_cloud_title_sync SET uploadedList=?,completed=?
    WHERE accountId=? AND titleId=? AND syncRevision=? AND completed=0`);
  const expired = db.prepare(`SELECT accountId,titleId,syncRevision FROM native_cloud_title_sync
    WHERE completed=0 AND createdAt<?`);
  const expiredForTitle = db.prepare(`SELECT accountId,titleId,syncRevision
    FROM native_cloud_title_sync WHERE completed=0 AND createdAt<?
    AND accountId=? AND titleId=?`);
  const deletePending = db.prepare(`DELETE FROM native_cloud_title_sync
    WHERE accountId=? AND titleId=? AND syncRevision=? AND completed=0`);

  async function pruneExpired(store, accountId, titleId) {
    if (!store?.abandonRevision) throw new Error('Native cloud store required for title cleanup.');
    const cutoff = new Date(Date.now() - PENDING_LIFETIME_MS).toISOString();
    if ((accountId === undefined) !== (titleId === undefined))
      throw new Error('Title cleanup requires both account and title.');
    const rows = accountId === undefined ? expired.all(cutoff)
      : expiredForTitle.all(cutoff, String(accountId), titleId);
    for (const row of rows) {
      await store.abandonRevision(row.accountId, row.titleId, row.syncRevision, () => {
        if (deletePending.run(row.accountId, row.titleId, row.syncRevision).changes !== 1)
          throw new Error('Pending native title changed during cleanup.');
      });
    }
  }

  function begin(accountId, titleId, baseRevision, body) {
    const account = String(accountId);
    if (!/^[0-9]{1,20}$/.test(account) || !TITLE.test(titleId))
      throw new Error('Invalid native title key.');
    const base = revision(baseRevision);
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        typeof body.lineageId !== 'string' || !UUID.test(body.lineageId) ||
        typeof body.saveDateTime !== 'string' || body.saveDateTime.length < 1 ||
        body.saveDateTime.length > 64 || !Array.isArray(body.uploadDataList) ||
        !Array.isArray(body.deleteDataList) || body.uploadDataList.length > 128 ||
        body.deleteDataList.length > 128)
      throw new Error('Invalid native title sync body.');
    const uploads = body.uploadDataList.map(value => descriptor(value, false));
    const deletions = body.deleteDataList.map(value => descriptor(value, true));
    if (deletions.length) throw new Error('Native title deletion needs a verified wire trace.');
    if (new Set(uploads.map(item => item.dirName)).size !== uploads.length)
      throw new Error('Duplicate native save directory.');
    const uploadJson = JSON.stringify(uploads);
    db.exec('BEGIN IMMEDIATE');
    try {
      const existing = pending.get(account, titleId);
      if (existing) {
        if (existing.baseRevision !== base || existing.lineageId !== body.lineageId ||
            existing.saveDateTime !== body.saveDateTime || existing.uploadList !== uploadJson)
          throw new Error('A different native title sync is already pending.');
        db.exec('COMMIT');
        return existing.syncRevision;
      }
      const head = latest.get(account, titleId);
      if (base !== (head?.syncRevision ?? '0'))
        throw new Error('Native title sync revision conflict.');
      const next = BigInt(base) + 1n;
      if (next > MAX_REVISION) throw new Error('Native title sync revision exhausted.');
      const nextText = String(next);
      insert.run(account, titleId, base, nextText, body.lineageId,
        body.saveDateTime, uploadJson, '[]', uploads.length === 0 ? 1 : 0,
        new Date().toISOString());
      db.exec('COMMIT');
      return nextText;
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }

  function expected(accountId, titleId, syncRevision, dirName, dataRevision, fullSize) {
    const row = byRevision.get(String(accountId), titleId, revision(syncRevision));
    if (!row || row.completed) return false;
    return JSON.parse(row.uploadList).some(item =>
      item.dirName === dirName && item.revision === dataRevision && item.fullSize === fullSize);
  }

  function readable(accountId, titleId, syncRevision) {
    return byRevision.get(String(accountId), titleId, revision(syncRevision))?.completed === 1;
  }

  function uploadedInTransaction(accountId, titleId, syncRevision, dirName, dataRevision, fullSize) {
    const account = String(accountId);
    const rev = revision(syncRevision);
    const row = byRevision.get(account, titleId, rev);
    if (!row || row.completed) throw new Error('Native title sync is unavailable.');
    const uploads = JSON.parse(row.uploadList);
    if (!uploads.some(item => item.dirName === dirName &&
        item.revision === dataRevision && item.fullSize === fullSize))
      throw new Error('Native save does not match its title sync.');
    const done = new Set(JSON.parse(row.uploadedList));
    done.add(dirName);
    if (mark.run(JSON.stringify([...done]), done.size === uploads.length ? 1 : 0,
        account, titleId, rev).changes !== 1)
      throw new Error('Native title sync changed concurrently.');
    return done.size === uploads.length;
  }

  function uploaded(accountId, titleId, syncRevision, dirName, dataRevision, fullSize) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const completed = uploadedInTransaction(accountId, titleId, syncRevision,
        dirName, dataRevision, fullSize);
      db.exec('COMMIT');
      return completed;
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }

  return { begin, expected, readable, uploaded, uploadedInTransaction,
    pruneExpired,
    latest: (accountId, titleId) => latest.get(String(accountId), titleId) ?? null };
}
