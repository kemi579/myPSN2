import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { openDatabase } from "../database.mjs";

test("isolated native probe account can be created and revoked without touching other bindings", t => {
  const dataDir = mkdtempSync(path.join(tmpdir(), "freedom-probe-provision-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const owner = "1000000000000000001";
  const db = openDatabase(dataDir);
  db.prepare("INSERT INTO users(accountId,onlineId,lastOnlineDate) VALUES (?,?,?)")
    .run(owner, "Owner", new Date().toISOString());
  db.close();
  const bindingsFile = path.join(dataDir, "np_token_bindings.json");
  writeFileSync(bindingsFile, JSON.stringify({ tokens: { ["a".repeat(64)]: owner } }));
  const tokenFile = path.join(dataDir, "native-probe-token.txt");
  const script = path.resolve(import.meta.dirname, "..", "tools", "provision-native-probe.mjs");
  const run = (...args) => JSON.parse(execFileSync(process.execPath,
    [script, ...args], { encoding: "utf8" }));

  const created = run("create", dataDir, tokenFile);
  assert.match(created.accountId, /^8\d{18}$/);
  assert.match(created.onlineId, /^FProbe_[0-9a-f]{8}$/);
  const token = readFileSync(tokenFile, "utf8").trim();
  assert.match(token, /^[A-Za-z0-9_-]{15}$/);
  const digest = crypto.createHash("sha256").update(token).digest("hex");
  let bindings = JSON.parse(readFileSync(bindingsFile, "utf8"));
  assert.equal(bindings.tokens[digest], created.accountId);
  assert.equal(bindings.tokens["a".repeat(64)], owner);
  assert.equal(JSON.stringify(bindings).includes(token), false);
  const reopened = openDatabase(dataDir);
  assert.equal(reopened.prepare("SELECT platform FROM users WHERE accountId=?")
    .get(created.accountId).platform, "PS5");
  reopened.close();

  writeFileSync(path.join(dataDir, "party_state.json"), JSON.stringify({ sessions: [
    { members: [{ accountId: created.accountId }] },
  ] }));
  const refused = spawnSync(process.execPath,
    [script, "revoke", dataDir, created.accountId, tokenFile], { encoding: "utf8" });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /still a party member/);
  writeFileSync(path.join(dataDir, "party_state.json"), JSON.stringify({ sessions: [] }));
  assert.deepEqual(run("revoke", dataDir, created.accountId, tokenFile),
    { accountId: created.accountId, revoked: true });
  bindings = JSON.parse(readFileSync(bindingsFile, "utf8"));
  assert.equal(bindings.tokens[digest], undefined);
  assert.equal(bindings.tokens["a".repeat(64)], owner);
  const finalDb = openDatabase(dataDir);
  assert.equal(finalDb.prepare("SELECT 1 FROM users WHERE accountId=?").get(created.accountId), undefined);
  assert.ok(finalDb.prepare("SELECT 1 FROM users WHERE accountId=?").get(owner));
  finalDb.close();
});
