import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { WebSocket } from "ws";
import { startTestServer } from "./helpers.mjs";

const fqdn = "server.example.invalid";
const pollPath = "/np/pushRelay/poll";
const ackPath = "/np/pushRelay/ack";

async function bind(db, dataDir, users) {
  const tokens = {};
  for (const [accountId, onlineId, token] of users) {
    db.prepare("INSERT INTO users(accountId,onlineId,lastOnlineDate) VALUES (?,?,?)")
      .run(accountId, onlineId, new Date().toISOString());
    tokens[createHash("sha256").update(token).digest("hex")] = accountId;
  }
  await writeFile(path.join(dataDir, "np_token_bindings.json"), JSON.stringify({ tokens }));
}

function request(origin, pathname, token, method = "GET", body) {
  return fetch(origin + pathname, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function poll(origin, token) {
  const response = await request(origin, pollPath, token);
  assert.equal(response.status, 200);
  return response.json();
}

async function ack(origin, token, ids) {
  const response = await request(origin, ackPath, token, "POST", { ids });
  assert.equal(response.status, 200);
  return response.json();
}

test("relay routes are unavailable when Push2 diagnostics are disabled", async t => {
  const { origin } = await startTestServer(t);
  assert.equal((await request(origin, pollPath)).status, 404);
  assert.equal((await request(origin, ackPath, null, "POST", { ids: [] })).status, 404);
});

test("relay leases only bound account events, retries unacked events, and ACK prevents late WebSocket replay", async t => {
  let time = 1_000_000;
  const { origin, db, dataDir, push2 } = await startTestServer(t, {
    push2Diagnostic: { enabled: true, fqdn, clock: () => time },
  });
  const first = "1000000000000000001";
  const second = "1000000000000000002";
  const firstToken = "relayFirstBoundToken";
  const secondToken = "relaySecondBoundToken";
  await bind(db, dataDir, [[first, "First", firstToken], [second, "Second", secondToken]]);

  assert.equal((await request(origin, pollPath)).status, 401);
  assert.equal((await request(origin, pollPath, "freedom_vsh_tok")).status, 401);
  assert.equal((await request(origin, ackPath, null, "POST", { ids: [] })).status, 401);
  assert.equal((await request(origin, pollPath, firstToken, "POST")).status, 405);
  assert.deepEqual((await poll(origin, firstToken)).events, []);
  assert.deepEqual((await poll(origin, secondToken)).events, []);

  const event = { version: "2.1", method: 3001, dataType: "test:state",
    to: { accountId: JSON.rawJSON(first) }, body: { data: { sequence: 1 } } };
  assert.equal(push2.publish(first, event), 0);
  assert.deepEqual((await poll(origin, secondToken)).events, []);
  const response = await request(origin, pollPath, firstToken);
  const raw = await response.text();
  assert.match(raw, /"accountId":1000000000000000001/);
  const firstDelivery = JSON.parse(raw).events;
  assert.equal(firstDelivery.length, 1);
  assert.match(firstDelivery[0].id, /^[0-9a-f-]{36}$/);
  assert.deepEqual((await poll(origin, firstToken)).events, []);

  time += 10_001;
  const retried = (await poll(origin, firstToken)).events;
  assert.equal(retried.length, 1);
  assert.equal(retried[0].id, firstDelivery[0].id);
  assert.deepEqual(await ack(origin, secondToken, [retried[0].id]), { acked: 0 });
  assert.deepEqual(await ack(origin, firstToken, [retried[0].id]), { acked: 1 });
  assert.deepEqual(await ack(origin, firstToken, [retried[0].id]), { acked: 0 });
  time += 10_001;
  assert.deepEqual((await poll(origin, firstToken)).events, []);

  const socket = new WebSocket(origin.replace(/^http/, "ws") + "/np/pushNotification",
    ["np-pushpacket"], { headers: { Authorization: `Bearer ${firstToken}` } });
  t.after(() => socket.terminate());
  let frames = 0;
  socket.on("message", () => frames++);
  await once(socket, "open");
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(frames, 0);
});

test("relay polling remains available while native Push2 WebSocket is connected", async t => {
  const { origin, db, dataDir, push2 } = await startTestServer(t, {
    push2Diagnostic: { enabled: true, fqdn },
  });
  const accountId = "1000000000000000001";
  const token = "relaySocketBoundToken";
  await bind(db, dataDir, [[accountId, "SocketTester", token]]);
  await poll(origin, token); // Opt this account into the relay queue.
  const socket = new WebSocket(origin.replace(/^http/, "ws") + "/np/pushNotification",
    ["np-pushpacket"], { headers: { Authorization: `Bearer ${token}` } });
  t.after(() => socket.terminate());
  await once(socket, "open");
  const nativeFrame = once(socket, "message");
  const event = { version: "2.1", dataType: "test:live", body: { data: { sequence: 2 } } };
  assert.equal(push2.publish(accountId, event), 1);
  assert.deepEqual(JSON.parse((await nativeFrame)[0].toString()), event);
  const relayed = (await poll(origin, token)).events;
  assert.equal(relayed.length, 1);
  assert.deepEqual(relayed[0].payload, event);
  assert.deepEqual(await ack(origin, token, [relayed[0].id]), { acked: 1 });
  assert.deepEqual((await poll(origin, token)).events, []);
});

test("invalid party context is withheld from live WebSocket and relay", async t => {
  const { origin, db, dataDir, push2 } = await startTestServer(t, {
    push2Diagnostic: { enabled: true, fqdn },
  });
  const accountId = "1000000000000000001";
  const token = "relayInvalidContextToken";
  await bind(db, dataDir, [[accountId, "ContextTester", token]]);
  await poll(origin, token);
  const socket = new WebSocket(origin.replace(/^http/, "ws") + "/np/pushNotification",
    ["np-pushpacket"], { headers: { Authorization: `Bearer ${token}` } });
  t.after(() => socket.terminate());
  let frames = 0;
  socket.on("message", () => frames++);
  await once(socket, "open");
  const event = { dataType: "psn:sessionManager:sys:v2:ps:members:created",
    body: { data: { sessionId: "00000000-0000-4000-8000-00000000000b" } },
    contexts: [{ contextId: "00000000-0000-4000-8000-000000000003" }] };
  assert.equal(push2.publish(accountId, event), 0);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(frames, 0);
  assert.deepEqual((await poll(origin, token)).events, []);
});

test("relay poll batches are bounded and expired events disappear", async t => {
  let time = 1_000_000;
  const { origin, db, dataDir, push2 } = await startTestServer(t, {
    push2Diagnostic: { enabled: true, fqdn, clock: () => time },
  });
  const accountId = "1000000000000000001";
  const token = "relayBatchBoundToken";
  await bind(db, dataDir, [[accountId, "BatchTester", token]]);
  await poll(origin, token);
  for (let i = 0; i < 11; i++) {
    push2.publish(accountId, { dataType: "test:state", body: { data: { sequence: i } } });
  }
  const first = (await poll(origin, token)).events;
  const second = (await poll(origin, token)).events;
  assert.equal(first.length, 8);
  assert.equal(second.length, 3);
  assert.deepEqual((await poll(origin, token)).events, []);
  assert.equal(new Set([...first, ...second].map(item => item.id)).size, 11);
  assert.deepEqual(await ack(origin, token, first.map(item => item.id)), { acked: 8 });
  assert.deepEqual(await ack(origin, token, second.map(item => item.id)), { acked: 3 });
  push2.publish(accountId, { dataType: "test:customMessage:created", body: { data: {} } });
  time += 30_001;
  assert.deepEqual((await poll(origin, token)).events, []);
});

test("relay poll responses fit the console HTTP body limit during signaling bursts", async t => {
  const { origin, db, dataDir, push2 } = await startTestServer(t, {
    push2Diagnostic: { enabled: true, fqdn },
  });
  const accountId = "1000000000000000001";
  const token = "relaySizeBoundToken";
  await bind(db, dataDir, [[accountId, "SizeTester", token]]);
  await poll(origin, token);
  for (let i = 0; i < 5; i++) {
    push2.publish(accountId, {
      dataType: "test:customMessage:created",
      body: { data: { sequence: i, payload: "a".repeat(16_000) } },
    });
  }
  const firstResponse = await request(origin, pollPath, token);
  const firstBody = await firstResponse.text();
  const secondResponse = await request(origin, pollPath, token);
  const secondBody = await secondResponse.text();
  assert.ok(Buffer.byteLength(firstBody) <= 60 * 1024);
  assert.ok(Buffer.byteLength(secondBody) <= 60 * 1024);
  const first = JSON.parse(firstBody).events;
  const second = JSON.parse(secondBody).events;
  assert.equal(first.length, 3);
  assert.equal(second.length, 2);
  assert.equal(new Set([...first, ...second].map(item => item.id)).size, 5);
});

test("relay drops queued party events after recipient leaves the party", async t => {
  const { origin, db, dataDir } = await startTestServer(t, {
    push2Diagnostic: { enabled: true, fqdn },
  });
  const owner = "1000000000000000001";
  const guest = "1000000000000000002";
  const ownerToken = "relayPartyOwnerToken";
  const guestToken = "relayPartyGuestToken";
  await bind(db, dataDir, [[owner, "Owner", ownerToken], [guest, "Guest", guestToken]]);
  const contextId = "00000000-0000-4000-8000-000000000020";
  const created = await request(origin, "/np/sessionManager/v2/partySessions", ownerToken, "POST", {
    v2PartySessions: [{ visibilityType: "PUBLIC", joinableUserType: "ANYONE", members: [{ accountId: "me", platform: "PS5",
      pushContexts: [{ contextId }] }] }],
  });
  assert.equal(created.status, 200);
  const sessionId = (await created.json()).v2PartySessions[0].sessionId;
  const base = `/np/sessionManager/v2/partySessions/${sessionId}`;
  await poll(origin, ownerToken);
  const joined = await request(origin, base + "/members/me", guestToken, "POST", {
    members: [{ accountId: "me", platform: "PS5" }],
  });
  assert.equal(joined.status, 200);
  const left = await request(origin, base + "/members/me", ownerToken, "DELETE");
  assert.equal(left.status, 200);
  assert.deepEqual((await poll(origin, ownerToken)).events, []);
});
