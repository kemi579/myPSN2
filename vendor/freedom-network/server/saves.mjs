import { createHash, randomUUID } from "node:crypto";
import { createReadStream, mkdirSync, openSync, unlinkSync } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { HttpError, json } from "./http.mjs";

const collection = "/freedom/api/saves";
const maxFiles = 1000;

function parseKey(pathname) {
  const match = /^\/freedom\/api\/saves\/([A-Z0-9_-]{1,32})\/([^/]+)$/.exec(pathname);
  if (!match) throw new HttpError(400, "Expected a title ID and file name.");
  let name;
  try {
    name = decodeURIComponent(match[2]).normalize("NFC");
  } catch {
    throw new HttpError(400, "Invalid file name encoding.");
  }
  // The name is a display label, never part of a server path. Keep it safe on Windows too.
  if (Buffer.byteLength(name) > 240 || /[\p{Cc}\p{Cf}<>:"/\\|?*]/u.test(name) ||
      /[ .]$/.test(name) || /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(name)) {
    throw new HttpError(400, "Choose a Windows-compatible file name up to 240 UTF-8 bytes.");
  }
  return [match[1], name];
}

function disposition(name) {
  const fallback = name.replace(/[^\w. -]/g, "_");
  const encoded = encodeURIComponent(name).replace(/['()*]/g, c => "%" + c.charCodeAt(0).toString(16));
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

// A companion that has an older list can guard an update or deletion with the saved digest.
function checkVersion(headers, current) {
  const etag = current && '"' + current.sha256 + '"';
  function matches(value, weak) {
    if (!etag) return false;
    return value.split(",").some(part => {
      const tag = part.trim();
      return tag === "*" || tag === etag || (weak && tag === "W/" + etag);
    });
  }
  const match = headers["if-match"];
  const exclude = headers["if-none-match"];
  if ((match !== undefined && !matches(match, false)) ||
      (exclude !== undefined && matches(exclude, true))) {
    throw new HttpError(412, "The save changed on another device. Refresh your files and try again.");
  }
}

async function receive(req, path, maxBytes) {
  const digest = createHash("sha256");
  let size = 0;
  const file = await open(path, "wx", 0o600);
  try {
    // Leave the socket writable on a chunked overflow so the client can read the 413.
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > maxBytes) throw new HttpError(413, "Save exceeds the file size limit.");
      digest.update(chunk);
      await file.writeFile(chunk);
    }
    if (!req.complete || !size) throw new HttpError(400, "Send a complete, non-empty file.");
    await file.sync();
    return { size, sha256: digest.digest("hex") };
  } finally {
    await file.close();
  }
}

export function createSaves({
  db, dataDir, notify,
  maxBytes = Number(process.env.FREEDOM_SAVE_MAX_BYTES ?? 256 * 1024 ** 2),
  quotaBytes = Number(process.env.FREEDOM_SAVE_QUOTA_BYTES ?? 1024 ** 3),
}) {
  if (![maxBytes, quotaBytes].every(n => Number.isSafeInteger(n) && n > 0)) {
    throw new Error("Save size and quota must be positive integer byte counts.");
  }

  const dir = join(dataDir, "saves");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  db.exec(`
    CREATE TABLE IF NOT EXISTS saves (
      accountId TEXT NOT NULL REFERENCES users(accountId),
      titleId TEXT NOT NULL,
      fileName TEXT NOT NULL,
      blobId TEXT NOT NULL UNIQUE,
      size INTEGER NOT NULL CHECK(size > 0),
      sha256 TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      PRIMARY KEY(accountId, titleId, fileName)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS save_cleanup (blobId TEXT PRIMARY KEY) STRICT;
  `);
  const list = db.prepare(`SELECT titleId,fileName,size,sha256,updatedAt FROM saves
    WHERE accountId=? ORDER BY updatedAt DESC,titleId,fileName`);
  const lookup = db.prepare("SELECT * FROM saves WHERE accountId=? AND titleId=? AND fileName=?");
  const usage = db.prepare("SELECT COUNT(*) AS files, COALESCE(SUM(size),0) AS bytes FROM saves WHERE accountId=?");
  const upsert = db.prepare(`INSERT INTO saves(accountId,titleId,fileName,blobId,size,sha256,updatedAt)
    VALUES(?,?,?,?,?,?,?) ON CONFLICT(accountId,titleId,fileName) DO UPDATE SET
    blobId=excluded.blobId,size=excluded.size,sha256=excluded.sha256,updatedAt=excluded.updatedAt`);
  const remove = db.prepare("DELETE FROM saves WHERE accountId=? AND titleId=? AND fileName=?");
  const enqueue = db.prepare("INSERT INTO save_cleanup(blobId) VALUES(?)");
  const dequeue = db.prepare("DELETE FROM save_cleanup WHERE blobId=?");

  // Only generated IDs reach the filesystem. The queue covers both incomplete uploads
  // and retired versions if the service stops between a DB commit and an unlink.
  function pathFor(blobId) {
    if (!/^[a-f0-9-]{36}$/.test(blobId)) throw new Error("Invalid save blob identifier");
    return join(dir, blobId);
  }
  function discard(blobId) {
    try {
      unlinkSync(pathFor(blobId));
    } catch (error) {
      if (error.code !== "ENOENT") {
        console.warn("Save cleanup deferred until restart", error.code);
        return;
      }
    }
    dequeue.run(blobId);
  }
  for (const { blobId } of db.prepare("SELECT blobId FROM save_cleanup").all()) discard(blobId);

  function checkQuota(accountId, current, size) {
    const used = usage.get(accountId);
    if (!current && used.files >= maxFiles) throw new HttpError(409, "Save file count limit reached.");
    if (used.bytes - (current?.size ?? 0) + size > quotaBytes) {
      throw new HttpError(413, "This upload exceeds your cloud storage quota.");
    }
  }

  function publish(key, current, save, blobId) {
    db.exec("BEGIN IMMEDIATE");
    try {
      if (current) enqueue.run(current.blobId);
      if (save) {
        // Another file on this account may have finished while this upload streamed.
        checkQuota(key[0], current, save.size);
        upsert.run(...key, blobId, save.size, save.sha256, save.updatedAt);
        dequeue.run(blobId);
      } else {
        remove.run(...key);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  const uploading = new Set();
  return async function handle(req, res, pathname, accountId) {
    if (pathname === collection) {
      if (req.method !== "GET") throw new HttpError(405, "Use GET to list saves.");
      return json(res, 200, { saves: list.all(accountId), maxBytes, quotaBytes });
    }
    const [titleId, fileName] = parseKey(pathname);
    const key = [accountId, titleId, fileName];
    const current = lookup.get(...key);
    const lock = JSON.stringify(key);

    if (req.method === "GET") {
      if (!current) throw new HttpError(404, "Save not found.");
      // Open before yielding so a replacement cannot remove the file mid-lookup.
      const path = pathFor(current.blobId);
      const stream = createReadStream(path, { fd: openSync(path, "r") });
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Length": current.size,
        "Content-Disposition": disposition(fileName),
        "Content-Digest": "sha-256=:" + Buffer.from(current.sha256, "hex").toString("base64") + ":",
        "ETag": '"' + current.sha256 + '"',
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      });
      return pipeline(stream, res);
    }

    if (uploading.has(lock)) throw new HttpError(409, "An upload to this save is in progress.");
    checkVersion(req.headers, current);
    if (req.method === "DELETE") {
      if (!current) throw new HttpError(404, "Save not found.");
      publish(key, current);
      discard(current.blobId);
      notify(accountId, { type: "saves" });
      return json(res, 200, { ok: true });
    }
    if (req.method !== "PUT") throw new HttpError(405, "Use GET, PUT or DELETE for a save.");
    if (req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/octet-stream" ||
        (req.headers["content-encoding"] ?? "identity") !== "identity") {
      throw new HttpError(415, "Send the raw file as application/octet-stream.");
    }
    const length = Number(req.headers["content-length"] ?? 0);
    if (length > maxBytes) throw new HttpError(413, "Save exceeds the file size limit.");
    checkQuota(accountId, current, length);
    if (uploading.size >= 32) throw new HttpError(503, "All upload slots are busy. Try again shortly.");

    const blobId = randomUUID();
    enqueue.run(blobId);
    uploading.add(lock);
    let save;
    try {
      const info = await receive(req, pathFor(blobId), maxBytes);
      save = { titleId, fileName, ...info, updatedAt: new Date().toISOString() };
      publish(key, current, save, blobId);
    } catch (error) {
      discard(blobId);
      if (!req.complete && !res.headersSent) res.setHeader("Connection", "close");
      throw error;
    } finally {
      uploading.delete(lock);
    }
    if (current) discard(current.blobId);
    notify(accountId, { type: "saves" });
    return json(res, current ? 200 : 201, { save });
  };
}
