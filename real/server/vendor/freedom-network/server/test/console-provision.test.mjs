import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { startTestServer } from "./helpers.mjs";
import { createFreedom } from "../server.mjs";

const password = "local-test-only-passphrase";
const digest = token => createHash("sha256").update(token).digest("hex");

test("production provisioning bridge retains account linking across the NP service upgrade", async t => {
  const { base, dataDir } = await startTestServer(t);
  const registered = await fetch(base + "/register", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ onlineId: "BridgePlayer", password }),
  });
  assert.equal(registered.status, 201);
  const account = await registered.json();
  const keyPath = path.join(dataDir, "provision.key");
  const key = "a".repeat(64);
  writeFileSync(keyPath, key + "\n");
  const np = createFreedom({ dataDir, logDir: path.join(dataDir, "np-logs"),
    provisionBridge: { webDbPath: path.join(dataDir, "freedom.sqlite"), keyPath } });
  try {
    np.server.listen(0, "127.0.0.1");
    await once(np.server, "listening");
    const origin = `http://127.0.0.1:${np.server.address().port}`;
    const request = secret => fetch(origin + "/internal/freedom-console-provision", {
      method: "POST", headers: { Authorization: `Bearer ${account.token}`,
        "x-freedom-provision-key": secret },
    });
    assert.equal((await request("b".repeat(64))).status, 404);
    const linked = await request(key);
    assert.equal(linked.status, 200);
    const body = await linked.json();
    assert.equal(body.accountId, account.user.accountId);
    assert.match(body.npToken, /^[A-Za-z0-9_-]{15}$/);
    const profile = await fetch(origin + "/np/userProfile/v1/internal/users/me/profile", {
      headers: { Authorization: `Bearer ${body.npToken}` },
    });
    assert.equal(profile.status, 200);
  } finally { await np.close(); }
});

test("direct Freedom console registration and login bind only the verified account", async t => {
  const { base, origin, dataDir } = await startTestServer(t, { inviteCode: "test-invite" });
  const file = path.join(dataDir, "np_token_bindings.json");
  async function post(route, fields, status) {
    const response = await fetch(base + route, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ onlineId: "ConsolePlayer", password, ...fields }),
    });
    assert.equal(response.status, status);
    assert.equal(response.headers.get("cache-control"), "no-store");
    return response.json();
  }
  await post("/console/register", {}, 403);
  assert.equal(existsSync(file), false);
  const first = await post("/console/register", { inviteCode: "test-invite" }, 201);
  await post("/console/login", { password: "incorrect-password" }, 401);
  const web = await post("/login", { native: true }, 200);
  assert.equal(web.npToken, undefined);
  const second = await post("/console/login", { onlineId: "consoleplayer", accountId: "123" }, 200);
  assert.notEqual(first.npToken, second.npToken);
  const { tokens } = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(Object.keys(tokens).length, 2);
  for (const result of [first, second]) {
    assert.ok(Buffer.byteLength(JSON.stringify(result)) < 4096);
    assert.equal(result.user.onlineId, "ConsolePlayer");
    assert.equal(tokens[digest(result.npToken)], web.user.accountId);
    const profile = await fetch(origin + "/np/userProfile/v1/internal/users/me/profile", {
      headers: { Authorization: "Bearer " + result.npToken },
    });
    assert.equal((await profile.json()).accountId, web.user.accountId);
    const me = await fetch(base + "/me", { headers: { Authorization: "Bearer " + result.token } });
    assert.equal((await me.json()).user.accountId, web.user.accountId);
  }
});

test("failed native provisioning leaves a recoverable Freedom registration", async t => {
  const { base, dataDir } = await startTestServer(t);
  const bindingsFile = path.join(dataDir, "np_token_bindings.json");
  writeFileSync(bindingsFile, "invalid-json");
  const post = async (route, body) => {
    const response = await fetch(base + route, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  const credentials = { onlineId: "RecoverPlayer", password };
  const failed = await post("/console/register", credentials);
  assert.equal(failed.status, 503);
  assert.equal(failed.body.token, undefined);
  assert.equal(failed.body.npToken, undefined);
  const web = await post("/login", credentials);
  assert.equal(web.status, 200);
  assert.equal(web.body.user.onlineId, "RecoverPlayer");
  unlinkSync(bindingsFile);
  const retry = await post("/console/login", credentials);
  assert.equal(retry.status, 200);
  assert.match(retry.body.npToken, /^[A-Za-z0-9_-]{15}$/);
  assert.equal(retry.body.user.accountId, web.body.user.accountId);
});

test("phone approval returns one web and one account-bound native credential per console", async t => {
  const { base, origin, dataDir, logDir } = await startTestServer(t);
  const bindingsFile = path.join(dataDir, "np_token_bindings.json");
  const unrelatedDigest = "a".repeat(64);
  const unrelatedAccount = "1000000000000000001";
  writeFileSync(bindingsFile, JSON.stringify({ tokens: { [unrelatedDigest]: unrelatedAccount }, retained: true }));

  async function request(route, data, token, status = 200) {
    const response = await fetch(base + route, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: data && JSON.stringify(data),
    });
    const body = await response.json();
    assert.equal(response.status, status, body.error);
    return body;
  }
  async function register(onlineId) {
    return request("/register", { onlineId, password }, null, 201);
  }
  async function provision(account) {
    const started = await request("/device/start-code", {});
    assert.ok(Buffer.byteLength(JSON.stringify(started)) < 4096);
    assert.equal(started.qrUrl, undefined);
    await request("/device/poll", { deviceToken: started.deviceToken }, null, 202);
    const approved = await request("/device/approve", { code: started.code }, account.token);
    assert.deepEqual(approved, { ok: true });
    return request("/device/poll", { deviceToken: started.deviceToken });
  }

  const firstAccount = await register("ConsoleOne");
  const first = await provision(firstAccount);
  assert.match(first.npToken, /^[A-Za-z0-9_-]{15}$/);
  assert.notEqual(first.token, firstAccount.token);
  assert.equal(first.user.accountId, firstAccount.user.accountId);
  const secondAccount = await register("ConsoleTwo");
  const second = await provision(secondAccount);
  assert.match(second.npToken, /^[A-Za-z0-9_-]{15}$/);
  assert.notEqual(second.npToken, first.npToken);

  for (const [issued, account] of [[first, firstAccount], [second, secondAccount]]) {
    const native = await fetch(origin + "/np/userProfile/v1/internal/users/me/profile", {
      headers: { Authorization: `Bearer ${issued.npToken}` },
    });
    assert.equal(native.status, 200);
    assert.equal((await native.json()).accountId, account.user.accountId);
  }

  const bindings = JSON.parse(readFileSync(bindingsFile, "utf8"));
  assert.equal(bindings.retained, true);
  assert.equal(bindings.tokens[unrelatedDigest], unrelatedAccount);
  assert.equal(bindings.tokens[digest(first.npToken)], firstAccount.user.accountId);
  assert.equal(bindings.tokens[digest(second.npToken)], secondAccount.user.accountId);
  assert.equal(Object.keys(bindings.tokens).length, 3);
  assert.equal(JSON.stringify(bindings).includes(first.npToken), false);
  assert.equal(JSON.stringify(bindings).includes(second.npToken), false);
  if (process.platform !== "win32") assert.equal(statSync(bindingsFile).mode & 0o777, 0o600);

  await request("/device/poll", { deviceToken: "missing" }, null, 410);
  const allRequests = readFileSync(path.join(logDir, "requests.jsonl"), "utf8");
  const nativeRequests = readFileSync(path.join(logDir, "np_requests.jsonl"), "utf8");
  assert.equal(allRequests.includes(first.npToken) || allRequests.includes(second.npToken), false);
  assert.equal(nativeRequests.includes(first.npToken) || nativeRequests.includes(second.npToken), false);
});

test("approval alone does not provision and replay cannot issue another binding", async t => {
  const { base, dataDir } = await startTestServer(t);
  const request = async (route, data, token, status = 200) => {
    const response = await fetch(base + route, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: data && JSON.stringify(data),
    });
    const body = await response.json();
    assert.equal(response.status, status, body.error);
    return body;
  };
  const account = await request("/register", { onlineId: "ReplayConsole", password }, null, 201);
  const started = await request("/device/start-code", {});
  await request("/device/approve", { code: started.code }, account.token);
  const bindingsFile = path.join(dataDir, "np_token_bindings.json");
  assert.equal(existsSync(bindingsFile), false);
  const issued = await request("/device/poll", { deviceToken: started.deviceToken });
  assert.match(issued.npToken, /^[A-Za-z0-9_-]{15}$/);
  const bindings = JSON.parse(readFileSync(bindingsFile, "utf8"));
  assert.equal(Object.keys(bindings.tokens).length, 1);
  await request("/device/poll", { deviceToken: started.deviceToken }, null, 410);
  assert.deepEqual(JSON.parse(readFileSync(bindingsFile, "utf8")), bindings);
});

test("incompatible legacy online ID is rejected before approval consumes the code", async t => {
  const { base, dataDir, db } = await startTestServer(t);
  const request = async (route, data, token, status = 200) => {
    const response = await fetch(base + route, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(data),
    });
    const body = await response.json();
    assert.equal(response.status, status, body.error);
    return body;
  };
  const account = await request("/register", { onlineId: "LegacyOriginal", password }, null, 201);
  const started = await request("/device/start-code", {});
  const legacy = "L".repeat(17);
  db.prepare("UPDATE users SET onlineId=? WHERE accountId=?").run(legacy, account.user.accountId);
  const rejected = await request("/device/approve", { code: started.code }, account.token, 400);
  assert.match(rejected.error, /3 to 16/);
  assert.equal(existsSync(path.join(dataDir, "np_token_bindings.json")), false);
  await request("/device/poll", { deviceToken: started.deviceToken }, null, 202);
  db.prepare("UPDATE users SET onlineId=? WHERE accountId=?").run("LegacyOriginal", account.user.accountId);
  await request("/device/approve", { code: started.code }, account.token);
  const linked = await request("/device/poll", { deviceToken: started.deviceToken });
  assert.match(linked.npToken, /^[A-Za-z0-9_-]{15}$/);
});
