#!/usr/bin/env node
// Create/revoke an isolated NP identity for native-party-probe.mjs.
// The credential is written only to a mode-0600 file, never to stdout.
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";

const usage = "Usage: node tools/provision-native-probe.mjs create NP_DATA_DIR ABSOLUTE_TOKEN_FILE\n" +
  "       node tools/provision-native-probe.mjs revoke NP_DATA_DIR ACCOUNT_ID ABSOLUTE_TOKEN_FILE\n";
const accountPattern = /^8\d{18}$/;
const namePattern = /^FProbe_[0-9a-f]{8}$/;

function bindingsAt(dataDir) {
  const file = path.join(dataDir, "np_token_bindings.json");
  const value = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : { tokens: {} };
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      !value.tokens || typeof value.tokens !== "object" || Array.isArray(value.tokens)) {
    throw new Error("Invalid NP token binding file.");
  }
  return { file, value };
}

function writeBindings(file, value) {
  const temporary = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(value), { mode: 0o600, flag: "wx" });
    fs.renameSync(temporary, file);
    fs.chmodSync(file, 0o600);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function checkPaths(dataDirInput, tokenFileInput) {
  if (!path.isAbsolute(dataDirInput) || !path.isAbsolute(tokenFileInput)) {
    throw new Error("Data directory and token file must be absolute paths.");
  }
  const dataDir = fs.realpathSync(dataDirInput);
  const databaseFile = path.join(dataDir, "freedom.sqlite");
  if (!fs.statSync(databaseFile).isFile()) throw new Error("NP database is missing.");
  const tokenFile = path.resolve(tokenFileInput);
  if (tokenFile === databaseFile || tokenFile === path.join(dataDir, "np_token_bindings.json")) {
    throw new Error("Token file path conflicts with server data.");
  }
  return { dataDir, databaseFile, tokenFile };
}

function withDb(databaseFile, callback) {
  const db = new DatabaseSync(databaseFile);
  try {
    db.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000;");
    return callback(db);
  } finally { db.close(); }
}

function create(dataDir, databaseFile, tokenFile) {
  if (fs.existsSync(tokenFile)) throw new Error("Token file already exists.");
  const { file, value } = bindingsAt(dataDir);
  const accountId = (8000000000000000000n +
    crypto.randomBytes(8).readBigUInt64BE() % 1000000000000000000n).toString();
  // Native PSN online IDs are limited to 16 characters. Keep probe names
  // within that bound so the daemon's member-event parser can accept them.
  const onlineId = `FProbe_${crypto.randomBytes(4).toString("hex")}`;
  const token = crypto.randomBytes(11).toString("base64url");
  const digest = crypto.createHash("sha256").update(token).digest("hex");
  if (value.tokens[digest]) throw new Error("Token collision; retry.");
  fs.writeFileSync(tokenFile, `${token}\n`, { mode: 0o600, flag: "wx" });
  let committed = false;
  let bindingWritten = false;
  try {
    withDb(databaseFile, db => {
      db.exec("BEGIN IMMEDIATE");
      try {
        db.prepare("INSERT INTO users(accountId,onlineId,onlineStatus,platform,lastOnlineDate) VALUES (?,?,?,?,?)")
          .run(accountId, onlineId, "offline", "PS5", new Date().toISOString());
        value.tokens[digest] = accountId;
        writeBindings(file, value);
        bindingWritten = true;
        db.exec("COMMIT");
        committed = true;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    });
  } finally {
    if (!committed) {
      if (bindingWritten) {
        delete value.tokens[digest];
        writeBindings(file, value);
      }
      fs.rmSync(tokenFile, { force: true });
    }
  }
  return { accountId, onlineId, tokenFile };
}

function revoke(dataDir, databaseFile, accountId, tokenFile) {
  if (!accountPattern.test(accountId)) throw new Error("Expected a probe account ID.");
  const stateFile = path.join(dataDir, "party_state.json");
  if (fs.existsSync(stateFile)) {
    const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    const sessions = Array.isArray(state?.sessions) ? state.sessions : state?.sessionId ? [state] : [];
    if (sessions.some(session => session.members?.some(member => String(member.accountId) === accountId))) {
      throw new Error("Probe account is still a party member; leave the party first.");
    }
  }
  const { file, value } = bindingsAt(dataDir);
  const digests = Object.entries(value.tokens).filter(([, id]) => id === accountId).map(([digest]) => digest);
  if (digests.length !== 1) throw new Error("Expected exactly one bound probe token.");
  if (fs.existsSync(tokenFile)) {
    const token = fs.readFileSync(tokenFile, "utf8").trim();
    const digest = crypto.createHash("sha256").update(token).digest("hex");
    if (digest !== digests[0]) throw new Error("Token file does not match the account binding.");
  }
  withDb(databaseFile, db => {
    const user = db.prepare("SELECT onlineId,passwordHash FROM users WHERE accountId=?").get(accountId);
    if (!user || !namePattern.test(user.onlineId) || user.passwordHash) {
      throw new Error("Account is not an isolated probe identity.");
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      delete value.tokens[digests[0]];
      writeBindings(file, value);
      db.prepare("DELETE FROM users WHERE accountId=?").run(accountId);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      value.tokens[digests[0]] = accountId;
      writeBindings(file, value);
      throw error;
    }
  });
  fs.rmSync(tokenFile, { force: true });
  return { accountId, revoked: true };
}

function main(args) {
  if ((args[0] === "create" && args.length !== 3) ||
      (args[0] === "revoke" && args.length !== 4) ||
      !["create", "revoke"].includes(args[0])) {
    process.stderr.write(usage);
    process.exitCode = 2;
    return;
  }
  const { dataDir, databaseFile, tokenFile } = checkPaths(args[1], args.at(-1));
  const result = args[0] === "create" ? create(dataDir, databaseFile, tokenFile) :
    revoke(dataDir, databaseFile, args[2], tokenFile);
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

try { main(process.argv.slice(2)); }
catch (error) {
  process.stderr.write(`Probe provisioning failed: ${error.message}\n`);
  process.exitCode = 1;
}
