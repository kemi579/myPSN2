// Server endpoints behind the MangoScango fork's "myPSN2 link" panel
// (fork/mangoscango-mypsn2): the server-issued Account ID by onlineId and
// the profile avatar image, both CORS-readable for the browser-mediated
// flow. The activator payload itself never calls these.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createMyPsn } from "../src/server.mjs";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  "base64",
);

async function withServer(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mypsn2-act-test-"));
  const app = createMyPsn({ config: { dataDir: dir, logDir: path.join(dir, "logs"), region: "KZ", name: "myPSN2" } });
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try {
    await fn(base, dir);
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function call(base, route, { method = "GET", body } = {}) {
  const res = await fetch(base + route, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : {},
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data, headers: res.headers };
}

test("activator account endpoint returns the server-issued ID (dec + hex, CORS)", async () => {
  await withServer(async (base) => {
    const reg = await call(base, "/freedom/api/register", {
      method: "POST",
      body: { onlineId: "ForkTester", password: "SuperSecretPassword123!" },
    });
    assert.equal(reg.status, 201, JSON.stringify(reg.data));

    const missing = await call(base, "/mypsn2/activator/account");
    assert.equal(missing.status, 400);

    const unknown = await call(base, "/mypsn2/activator/account?onlineId=NobodyHere");
    assert.equal(unknown.status, 404);

    const res = await call(base, "/mypsn2/activator/account?onlineId=ForkTester");
    assert.equal(res.status, 200);
    assert.equal(res.data.ok, true);
    assert.equal(res.data.onlineId, "ForkTester");
    assert.match(res.data.accountIdDec, /^[0-9]+$/);
    assert.equal(res.data.accountIdHex, "0x" + BigInt(res.data.accountIdDec).toString(16));
    if (reg.data.accountId !== undefined) {
      assert.equal(res.data.accountIdDec, String(reg.data.accountId));
    }
    assert.equal(res.headers.get("access-control-allow-origin"), "*");

    const preflight = await call(base, "/mypsn2/activator/account", { method: "OPTIONS" });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), "*");

    const wrongMethod = await call(base, "/mypsn2/activator/account?onlineId=ForkTester", { method: "POST", body: {} });
    assert.equal(wrongMethod.status, 405);
  });
});

test("activator avatar endpoint serves the stored profile image only when set", async () => {
  await withServer(async (base, dir) => {
    const reg = await call(base, "/freedom/api/register", {
      method: "POST",
      body: { onlineId: "AvatarTester", password: "SuperSecretPassword123!" },
    });
    assert.equal(reg.status, 201, JSON.stringify(reg.data));

    const account = await call(base, "/mypsn2/activator/account?onlineId=AvatarTester");
    const dec = account.data.accountIdDec;

    const none = await call(base, "/mypsn2/activator/avatar?onlineId=AvatarTester");
    assert.equal(none.status, 404);
    assert.equal(none.data.ok, false);

    const avatarDir = path.join(dir, "avatars");
    fs.mkdirSync(avatarDir, { recursive: true });
    fs.writeFileSync(path.join(avatarDir, `${dec}.png`), PNG_1X1);

    const res = await fetch(base + "/mypsn2/activator/avatar?onlineId=AvatarTester");
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "image/png");
    assert.equal(res.headers.get("access-control-allow-origin"), "*");
    const bytes = Buffer.from(await res.arrayBuffer());
    assert.deepEqual([...bytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  });
});
