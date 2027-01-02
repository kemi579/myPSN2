// The server remembers the console IP from the console's own discovery
// probe / console API calls and advertises the external activator's web UI
// address (activatorUrl) in /freedom/health, so the pre-activation step
// (MangoScango ps5-account-tools on :6769) is part of our flow without the
// activator itself talking to our servers or its code entering the repo.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createMyPsn } from "../src/server.mjs";

async function withServer(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mypsn2-hint-test-"));
  const app = createMyPsn({ config: { dataDir: dir, logDir: path.join(dir, "logs"), region: "KZ", name: "myPSN2" } });
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try {
    await fn(base);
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
  return { status: res.status, data: await res.json().catch(() => null) };
}

test("health has no activator hint before the console ever contacts us", async () => {
  await withServer(async (base) => {
    const health = await call(base, "/freedom/health");
    assert.equal(health.status, 200);
    assert.equal(health.data.consoleIp, null);
    assert.equal(health.data.activatorUrl, null);
  });
});

test("discovery probe from the console publishes its activatorUrl", async () => {
  await withServer(async (base) => {
    const discover = await call(base, "/mypsn2/discover", { method: "POST", body: {} });
    assert.equal(discover.status, 200);

    const health = await call(base, "/freedom/health");
    assert.equal(health.data.consoleIp, "127.0.0.1");
    assert.equal(health.data.activatorUrl, "http://127.0.0.1:6769");
  });
});

test("console API calls also publish the activatorUrl", async () => {
  await withServer(async (base) => {
    // Vendor validation will reject this body; the hint recording happens
    // on the console's connection itself, before dispatch.
    await call(base, "/freedom/api/console/register", { method: "POST", body: {} });

    const health = await call(base, "/mypsn/health");
    assert.equal(health.data.consoleIp, "127.0.0.1");
    assert.equal(health.data.activatorUrl, "http://127.0.0.1:6769");
  });
});
