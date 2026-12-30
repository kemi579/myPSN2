import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";

export function openDatabase(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path.join(dataDir, "freedom.sqlite"));
  db.exec("PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000;");
  const { user_version: version } = db.prepare("PRAGMA user_version").get();
  if (version > 1) throw new Error("This database needs a newer Freedom server.");
  if (version === 0) {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(SQL);
      const source = path.join(dataDir, "freedom_db.json");
      if (fs.existsSync(source)) importLegacy(db, JSON.parse(fs.readFileSync(source, "utf8")));
      db.exec("PRAGMA user_version=1; COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      db.close();
      throw err;
    }
  }
  return db;
}

const SQL = `
CREATE TABLE users (
  accountId TEXT PRIMARY KEY,
  onlineId TEXT COLLATE NOCASE NOT NULL UNIQUE,
  passwordHash TEXT,
  aboutMe TEXT NOT NULL DEFAULT '',
  onlineStatus TEXT NOT NULL DEFAULT 'offline' CHECK (onlineStatus IN ('online','offline','away')),
  platform TEXT NOT NULL DEFAULT 'PC',
  playingTitleId TEXT NOT NULL DEFAULT '',
  playingTitleName TEXT NOT NULL DEFAULT '',
  lastOnlineDate TEXT NOT NULL
) STRICT;
CREATE TABLE sessions (
  tokenHash TEXT PRIMARY KEY,
  accountId TEXT NOT NULL REFERENCES users ON DELETE CASCADE,
  expiresAt INTEGER NOT NULL
) STRICT;
CREATE INDEX sessions_expiry ON sessions(expiresAt);
CREATE TABLE relationships (
  sender TEXT NOT NULL REFERENCES users ON DELETE CASCADE,
  recipient TEXT NOT NULL REFERENCES users ON DELETE CASCADE,
  accepted INTEGER NOT NULL DEFAULT 0 CHECK (accepted IN (0,1)),
  CHECK(sender != recipient),
  PRIMARY KEY(sender,recipient)
) STRICT;
CREATE UNIQUE INDEX pair ON relationships(min(sender,recipient),max(sender,recipient));
CREATE INDEX received ON relationships(recipient);
`;

// Old profiles are reserved until the operator sets a password. Old tokens are discarded.
function importLegacy(db, legacy) {
  if (!legacy?.users || Array.isArray(legacy.users) || typeof legacy.users !== "object") {
    throw new Error("Invalid freedom_db.json. Migration cancelled.");
  }
  const add = db.prepare("INSERT INTO users(accountId,onlineId,aboutMe,platform,playingTitleId,playingTitleName,lastOnlineDate) VALUES(?,?,?,?,?,?,?)");
  const link = db.prepare("INSERT OR IGNORE INTO relationships(sender,recipient,accepted) VALUES(?,?,?)");
  const users = Object.values(legacy.users);
  for (const user of users) {
    if (typeof user.accountId !== "string" || !/^\d{1,20}$/.test(user.accountId) || !user.onlineId) {
      throw new Error("Invalid legacy account. Migration cancelled.");
    }
    add.run(user.accountId, user.onlineId, user.aboutMe || "", user.platform || "PS5",
      user.playingTitleId || "", user.playingTitleName || "", new Date().toISOString());
  }
  for (const u of users) for (const id of u.friends ?? []) link.run(u.accountId, id, 1);
  for (const u of users) {
    for (const id of u.requestsOut ?? []) link.run(u.accountId, id, 0);
    for (const id of u.requestsIn ?? []) link.run(id, u.accountId, 0);
  }
}
