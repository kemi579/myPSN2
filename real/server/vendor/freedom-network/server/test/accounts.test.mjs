import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTestServer } from "./helpers.mjs";
import { openDatabase } from "../database.mjs";

const password = "local-test-only-passphrase";
function call(base) {
  return async (route, method = "GET", data, token, status = 200) => {
    const response = await fetch(base + route, {
      method, headers: { "Content-Type": "application/json", "X-Freedom-Account-Id": "12",
        ...(token ? { Authorization: "Bearer " + token } : {}) },
      body: data && JSON.stringify(data),
    });
    const body = await response.json();
    assert.equal(response.status, status, method + " " + route + " " + (body.error || ""));
    return body;
  };
}

test("invite-only registration, case-insensitive sign-in, revocation and privacy", async t => {
  const inviteCode = "private-invite";
  const { base, origin, db } = await startTestServer(t, { inviteCode });
  const request = call(base);
  const info = await (await fetch(origin + "/freedom/health")).json();
  assert.equal(info.inviteRequired, true);
  assert.equal(JSON.stringify(info).includes(inviteCode), false);
  const account = { onlineId: "Player", password };
  await request("/register", "POST", account, null, 403);
  const session = await request("/register", "POST", { ...account, inviteCode }, null, 201);
  assert.match(session.user.accountId, /^[0-9]{19}$/);
  assert.equal(session.user.passwordHash, undefined);
  await request("/register", "POST", { onlineId: "player", password, inviteCode }, null, 409);
  await request("/login", "POST", { ...account, password: password + "x" }, null, 401);
  const login = await request("/login", "POST", { onlineId: "PLAYER", password });
  assert.equal(login.user.accountId, session.user.accountId);
  assert.notEqual(db.prepare("SELECT passwordHash FROM users").get().passwordHash, password);
  assert.notEqual(db.prepare("SELECT tokenHash FROM sessions").get().tokenHash, session.token);
  await request("/me", "GET", null, null, 401);
  await request("/logs", "GET", null, login.token, 404);
  await request("/users", "GET", null, login.token, 404);
  await request("/logout", "POST", null, session.token);
  await request("/me", "GET", null, session.token, 401);
  assert.equal((await request("/me", "GET", null, login.token)).user.onlineId, "Player");
  db.exec("UPDATE sessions SET expiresAt=0");
  await request("/me", "GET", null, login.token, 401);
});

test("new online IDs fit PS5 while existing longer IDs can still sign in", async t => {
  const { base, db } = await startTestServer(t);
  const request = call(base);
  const compatible = "N".repeat(16);
  const legacy = "L".repeat(17);
  const account = await request("/register", "POST", { onlineId: compatible, password }, null, 201);
  const rejected = await request("/register", "POST", { onlineId: legacy, password }, null, 400);
  assert.match(rejected.error, /3 to 16/);
  db.prepare("UPDATE users SET onlineId=? WHERE accountId=?").run(legacy, account.user.accountId);
  const login = await request("/login", "POST", { onlineId: legacy, password });
  assert.equal(login.user.accountId, account.user.accountId);
});

test("only a recipient can accept, only friends get game details, and either can remove", async t => {
  const { base } = await startTestServer(t);
  const request = call(base);
  const create = onlineId => request("/register", "POST", { onlineId, password }, null, 201);
  const [a, b, c] = await Promise.all(["Alpha", "Bravo", "Charlie"].map(create));
  await request("/friends", "POST", { onlineId: "Alpha" }, a.token, 400);
  await request("/friends", "POST", { onlineId: "Bravo" }, a.token);
  await request("/friends", "POST", { onlineId: "Alpha" }, b.token, 409);
  const route = "/friends/" + a.user.accountId;
  await request("/friends/" + b.user.accountId + "/accept", "POST", null, a.token, 404);
  await request(route + "/accept", "POST", null, c.token, 404);
  await request("/me", "PATCH", { aboutMe: "Game night" }, a.token);
  await request("/presence", "PUT", { playingTitleId: "bad/id" }, a.token, 400);
  await request("/presence", "PUT", { onlineStatus: "online", playingTitleId: "GAME01", playingTitleName: "Tradewinds" }, a.token);
  const pending = await request("/friends", "GET", null, b.token);
  assert.deepEqual(pending.incoming, [{ accountId: a.user.accountId, onlineId: "Alpha" }]);
  const { friends } = await request(route + "/accept", "POST", null, b.token);
  assert.equal(friends[0].aboutMe, "Game night");
  assert.equal(friends[0].playingTitleId, "GAME01");
  assert.equal(friends[0].playingTitleName, "Tradewinds");
  assert.deepEqual((await request("/friends", "GET", null, c.token)).friends, []);
  await request(route, "DELETE", null, c.token, 404);
  await request(route, "DELETE", null, b.token);
  assert.deepEqual((await request("/friends", "GET", null, a.token)).friends, []);
});

test("phone approval requires a session and the console secret can be exchanged only once", async t => {
  const { base, origin } = await startTestServer(t);
  const request = call(base);
  const owner = await request("/register", "POST", { onlineId: "BlueSky", password }, null, 201);
  const { deviceToken, code, qrUrl, verificationUrl } = await request("/device/start", "POST");
  assert.equal(verificationUrl, origin + "/link");
  assert.match(qrUrl, /^data:image\/svg\+xml;base64,/);
  await request("/device/approve", "POST", { code }, null, 401);
  await request("/device/poll", "POST", { deviceToken }, null, 202);
  await request("/device/approve", "POST", { code }, owner.token);
  await request("/device/approve", "POST", { code }, owner.token, 410);
  await request("/device/poll", "POST", { deviceToken: code }, null, 410);
  const tv = await request("/device/poll", "POST", { deviceToken });
  assert.equal(tv.npToken, undefined);
  assert.equal(tv.user.accountId, owner.user.accountId);
  assert.notEqual(tv.token, owner.token);
  await request("/device/poll", "POST", { deviceToken }, null, 410);
  await request("/logout", "POST", null, owner.token);
  await request("/me", "GET", null, tv.token);
});

test("legacy migration is transactional, preserves 19-digit IDs and relationships, and drops old credentials", t => {
  const dir = mkdtempSync(join(tmpdir(), "freedom-migrate-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "freedom_db.json");
  const [a, b] = ["1000000000000000001", "1000000000000000002"];
  writeFileSync(file, "{");
  assert.throws(() => openDatabase(dir));
  const data = JSON.stringify({ users: {
    [a]: { accountId: a, onlineId: "First", friends: [b], playingTitleId: "GAME02" },
    [b]: { accountId: b, onlineId: "Second", friends: [a] },
  }, tokens: { obsolete: a } });
  writeFileSync(file, data);
  for (let i = 0; i < 2; i++) {
    const db = openDatabase(dir);
    try {
      assert.equal(db.prepare("SELECT count(*) n FROM relationships WHERE accepted=1").get().n, 1);
      assert.equal(db.prepare("SELECT count(*) n FROM sessions").get().n, 0);
      assert.equal(db.prepare("SELECT playingTitleId FROM users WHERE accountId=?").get(a).playingTitleId, "GAME02");
      assert.equal(db.prepare("SELECT passwordHash FROM users WHERE accountId=?").get(a).passwordHash, null);
    } finally { db.close(); }
  }
  assert.equal(readFileSync(file, "utf8"), data);
});

test("operator activation enables a migrated ID once, preserving its existing friends", async t => {
  const { base, db, dataDir } = await startTestServer(t);
  db.exec("INSERT INTO users(accountId,onlineId,lastOnlineDate) VALUES ('21','West',''),('22','East',''); INSERT INTO relationships VALUES ('21','22',1)");
  const activate = input => spawnSync(process.execPath, [fileURLToPath(new URL("../activate.mjs", import.meta.url)), "West"], {
    env: { ...process.env, FREEDOM_DATA_DIR: dataDir }, input,
  });
  assert.equal(activate(password).status, 0);
  assert.equal(activate("attempted-replacement").status, 1);
  const request = call(base);
  const { token } = await request("/login", "POST", { onlineId: "West", password });
  const { friends } = await request("/friends", "GET", null, token);
  assert.deepEqual(friends.map(f => f.onlineId), ["East"]);
});
