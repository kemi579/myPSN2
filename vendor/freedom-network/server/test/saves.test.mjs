import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readdir } from "node:fs/promises";
import { request } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { startTestServer } from "./helpers.mjs";

const binary = { "Content-Type": "application/octet-stream" };

async function account(base, onlineId) {
  const registration = await fetch(base + "/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ onlineId, password: "test-Cloud-0520!" }),
  });
  assert.ok(registration.ok, "Test account should be registered");
  const { token } = await registration.json();
  const headers = { Authorization: "Bearer " + token };
  const url = base + "/saves";
  return {
    get: (key = "") => fetch(url + key, { headers }),
    put: (key, body, extra) => fetch(url + key, { method: "PUT", headers: { ...headers, ...binary, ...extra }, body }),
    remove: (key, extra) => fetch(url + key, { method: "DELETE", headers: { ...headers, ...extra } }),
    partial: key => request(url + key, { method: "PUT", headers: { ...headers, ...binary } }),
  };
}

test("save bytes round-trip independently for each account and title", async t => {
  const { base } = await startTestServer(t);
  const one = await account(base, "CloudOne");
  const two = await account(base, "CloudTwo");
  const fileName = "Slot 1 – 夜.sav";
  const key = "/PPSA00001/" + encodeURIComponent(fileName);
  const other = "/PPSA00002/" + encodeURIComponent(fileName);
  const bytes = randomBytes(384 * 1024 + 1);
  const sha256 = createHash("sha256").update(bytes).digest("hex");

  assert.equal((await fetch(base + "/saves" + key)).status, 401);
  const created = await one.put(key, bytes, { "If-None-Match": "*" });
  assert.equal(created.status, 201);
  const { save } = await created.json();
  assert.equal(save.sha256, sha256);
  assert.equal(save.fileName, fileName);
  assert.equal(save.titleId, "PPSA00001");
  assert.equal(save.size, bytes.length);
  assert.ok(Number.isFinite(Date.parse(save.updatedAt)));
  assert.deepEqual((await (await one.get()).json()).saves, [save]);
  assert.deepEqual((await (await two.get()).json()).saves, []);
  assert.equal((await two.get(key)).status, 404);
  assert.equal((await two.remove(key)).status, 404);
  assert.equal((await two.put(key, "second account")).status, 201);
  assert.equal((await one.put(other, "second title")).status, 201);

  const download = await one.get(key);
  assert.equal(download.status, 200);
  assert.equal(download.headers.get("content-type"), "application/octet-stream");
  assert.equal(download.headers.get("content-digest"), "sha-256=:" + Buffer.from(sha256, "hex").toString("base64") + ":");
  assert.ok(download.headers.get("content-disposition").includes("filename*=UTF-8''" + encodeURIComponent(fileName)));
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), bytes);
  const version = { "If-Match": download.headers.get("etag") };
  assert.equal((await one.put(key, "unconfirmed", { "If-None-Match": "*" })).status, 412);
  assert.equal((await one.put(key, "replacement", version)).status, 200);
  assert.equal((await one.remove(key, version)).status, 412);
  assert.equal(await (await one.get(key)).text(), "replacement");
  assert.equal((await one.remove(key)).status, 200);
  assert.equal((await one.get(key)).status, 404);
  assert.equal(await (await two.get(key)).text(), "second account");
  assert.equal(await (await one.get(other)).text(), "second title");
});

test("native save route uses bound console accounts, not a web session", async t => {
  const { origin, base } = await startTestServer(t);
  const registerConsole = async onlineId => {
    const response = await fetch(base + "/console/register", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ onlineId, password: "test-Cloud-0520!" }),
    });
    assert.equal(response.status, 201);
    return response.json();
  };
  const one = await registerConsole("NativeSaveOne");
  const two = await registerConsole("NativeSaveTwo");
  const route = origin + "/np/freedom/saves/PPSA38500/sdimg_SLOT0";
  const bytes = randomBytes(1024);
  const call = (token, method = "GET", body) => fetch(route, {
    method, headers: { Authorization: `Bearer ${token}`,
      ...(body ? { "Content-Type": "application/octet-stream" } : {}) }, body,
  });
  assert.equal((await call(one.token, "PUT", bytes)).status, 401);
  assert.equal((await call(one.npToken, "PUT", bytes)).status, 201);
  assert.equal((await call(two.npToken)).status, 404);
  assert.deepEqual(Buffer.from(await (await call(one.npToken)).arrayBuffer()), bytes);
  assert.deepEqual((await (await fetch(origin + "/np/freedom/saves", {
    headers: { Authorization: `Bearer ${two.npToken}` },
  })).json()).saves, []);
});

test("invalid names, content types and excessive uploads leave the last save intact", async t => {
  const { base } = await startTestServer(t, { saves: { maxBytes: 8, quotaBytes: 10 } });
  const user = await account(base, "CloudThree");
  const key = "/GAME/slot";
  for (const path of ["/lowercase/slot", "/GAME/..%2Fetc", "/GAME/%5Cfile", "/GAME/nul.dat",
                      "/GAME/%00", "/GAME/%FF", "/GAME/a%0D%0Aheader", "/GAME/" + "x".repeat(241)]) {
    assert.equal((await user.put(path, "x")).status, 400, path);
  }
  assert.equal((await user.put(key, "")).status, 400);
  assert.equal((await user.put(key, "x", { "Content-Type": "text/plain" })).status, 415);
  assert.equal((await user.put(key, "abcd")).status, 201);
  assert.equal((await user.put("/OTHER/two", "123456")).status, 201);
  assert.equal((await user.put(key, "012345678")).status, 413);
  assert.equal((await user.put(key, "12345")).status, 413);
  const chunked = user.partial(key);
  const result = new Promise((resolve, reject) => {
    chunked.on("response", res => { res.resume(); resolve(res.statusCode); });
    chunked.on("error", reject);
  });
  chunked.write("123456");
  chunked.end("789");
  assert.equal(await result, 413);
  assert.equal(await (await user.get(key)).text(), "abcd");
  assert.equal((await user.put(key, "wxyz")).status, 200);
  const listed = await (await user.get()).json();
  assert.equal(listed.maxBytes, 8);
  assert.equal(listed.quotaBytes, 10);
  assert.equal(listed.saves.length, 2);
});

test("concurrent and disconnected writers never expose a partial file or exceed quota", async t => {
  const { base, dataDir } = await startTestServer(t, { saves: { maxBytes: 10, quotaBytes: 10 } });
  const user = await account(base, "CloudFour");
  const key = "/GAME/slot";
  assert.equal((await user.put(key, "old")).status, 201);
  async function waitForFiles(count) {
    const dir = join(dataDir, "saves");
    for (let i = 0; i < 200; i++) {
      if ((await readdir(dir)).length === count) return;
      await delay(10);
    }
    assert.fail("Unexpected number of save files on disk, expected " + count);
  }
  const pending = user.partial(key);
  const status = new Promise((resolve, reject) => {
    pending.on("response", res => { res.resume(); resolve(res.statusCode); });
    pending.on("error", reject);
  });
  pending.write("first");
  await waitForFiles(2);
  assert.equal(await (await user.get(key)).text(), "old");
  assert.equal((await user.remove(key)).status, 409);
  assert.equal((await user.put(key, "also")).status, 409);
  assert.equal((await user.put("/GAME/b", "1234567")).status, 201);
  pending.end();
  assert.equal(await status, 413);
  await waitForFiles(2);
  const aborted = user.partial(key);
  aborted.on("error", () => {});
  aborted.write("x");
  await waitForFiles(3);
  aborted.destroy();
  await waitForFiles(2);
  assert.equal(await (await user.get(key)).text(), "old");
  assert.equal((await user.put(key, "new")).status, 200);
});
