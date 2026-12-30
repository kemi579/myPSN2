import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { WebSocket } from "ws";
import { startTestServer } from "./helpers.mjs";

const route = "/np/pushNotification";
const fqdn = "server.example.invalid";

function attempt(origin, token, protocols = ["np-pushpacket"], extraHeaders = {}) {
  const headers = { ...extraHeaders, ...(token ? { Authorization: `Bearer ${token}` } : {}) };
  const socket = new WebSocket(origin.replace(/^http/, "ws") + route, protocols, { headers });
  return new Promise(resolve => {
    let resolved = false;
    const finish = result => {
      if (resolved) return;
      resolved = true;
      resolve(result);
    };
    socket.on("open", () => finish({ status: 101, socket }));
    socket.on("unexpected-response", (_req, res) => {
      res.resume();
      finish({ status: res.statusCode, socket });
    });
    socket.on("error", err => finish({ status: 0, error: err }));
  });
}

test("Push2 discovery is opt-in and does not advertise an unconfigured endpoint", async t => {
  const dormant = await startTestServer(t);
  const ordinary = await fetch(dormant.origin + "/np/serveraddr");
  assert.deepEqual(await ordinary.json(), {});

  const { origin, logDir } = await startTestServer(t, { push2Diagnostic: { enabled: true } });
  const response = await fetch(origin + "/np/serveraddr", {
    headers: { Authorization: "Bearer should-never-be-logged" },
  });
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("content-type"), "application/json");
  assert.match((await response.json()).error, /not configured/);
  const log = await readFile(path.join(logDir, "np_push2_diag.jsonl"), "utf8");
  assert.equal(log.includes("should-never-be-logged"), false);
  assert.equal(log.includes("authorization"), false);
});

test("configured discovery returns only firmware-supported fields", async t => {
  const { origin } = await startTestServer(t, { push2Diagnostic: { enabled: true, fqdn } });
  const response = await fetch(origin + "/np/serveraddr");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "application/json");
  assert.deepEqual(await response.json(), { fqdn, retryIntervalMin: 120, retryIntervalMax: 180 });
  const otherMethod = await fetch(origin + "/np/serveraddr", { method: "POST" });
  assert.equal(otherMethod.status, 405);
  assert.equal(otherMethod.headers.get("allow"), "GET");
});

test("Push2 WebSocket accepts only bound NP tokens and records frame metadata", async t => {
  const { origin, db, dataDir, logDir } = await startTestServer(t, {
    push2Diagnostic: { enabled: true, fqdn },
  });
  const accountId = "1000000000000000001";
  const token = "testBoundToken1";
  db.prepare("INSERT INTO users(accountId,onlineId,lastOnlineDate) VALUES (?,?,?)")
    .run(accountId, "PushTester", new Date().toISOString());
  const digest = createHash("sha256").update(token).digest("hex");
  await writeFile(path.join(dataDir, "np_token_bindings.json"),
    JSON.stringify({ tokens: { [digest]: accountId } }));

  assert.equal((await attempt(origin)).status, 401);
  assert.equal((await attempt(origin, "freedom_vsh_tok")).status, 401);
  assert.equal((await attempt(origin, token, ["wrong-protocol"])).status, 400);
  const accepted = await attempt(origin, token);
  assert.equal(accepted.status, 101);
  assert.equal(accepted.socket.protocol, "np-pushpacket");
  t.after(() => accepted.socket.terminate());
  const closed = once(accepted.socket, "close");
  accepted.socket.send("PRIVATE_FRAME_PAYLOAD");
  accepted.socket.send(Buffer.from([0xde, 0xad, 0xbe, 0xef]));
  accepted.socket.close();
  await closed;
  const log = await readFile(path.join(logDir, "np_push2_diag.jsonl"), "utf8");
  const entries = log.trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(entries.filter(entry => entry.kind === "frame").map(({ binary, length }) => ({ binary, length })),
    [{ binary: false, length: 21 }, { binary: true, length: 4 }]);
  assert.equal(entries.some(entry => entry.kind === "upgrade" && entry.result === "bound"), true);
  assert.equal(log.includes(token), false);
  assert.equal(log.includes("PRIVATE_FRAME_PAYLOAD"), false);
  assert.equal(log.includes(accountId), false);
});

test("server-side Push2 publication stays with the bound recipient", async t => {
  const { origin, db, dataDir, push2 } = await startTestServer(t, {
    push2Diagnostic: { enabled: true, fqdn },
  });
  const firstId = "1000000000000000001";
  const secondId = "1000000000000000002";
  const firstToken = "pushRecipientOne";
  const secondToken = "pushRecipientTwo";
  for (const [id, name] of [[firstId, "First"], [secondId, "Second"]]) {
    db.prepare("INSERT INTO users(accountId,onlineId,lastOnlineDate) VALUES (?,?,?)")
      .run(id, name, new Date().toISOString());
  }
  const digest = token => createHash("sha256").update(token).digest("hex");
  await writeFile(path.join(dataDir, "np_token_bindings.json"), JSON.stringify({ tokens: {
    [digest(firstToken)]: firstId, [digest(secondToken)]: secondId,
  } }));
  const first = await attempt(origin, firstToken);
  const second = await attempt(origin, secondToken);
  assert.equal(first.status, 101);
  assert.equal(second.status, 101);
  t.after(() => { first.socket.terminate(); second.socket.terminate(); });
  let otherMessages = 0;
  second.socket.on("message", () => otherMessages++);
  const received = once(first.socket, "message");
  const event = { version: "2.1", method: 3001, dataType: "test", body: { data: { sequence: 1 } } };
  assert.equal(push2.publish(firstId, event), 1);
  assert.deepEqual(JSON.parse((await received)[0].toString()), event);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(otherMessages, 0);
  const closed = once(first.socket, "close");
  first.socket.close();
  await closed;
  assert.equal(push2.publish(firstId, event), 0);
  assert.equal(push2.publish(secondId, event), 1);
});

test("party join and signaling reach only bound member Push2 contexts", async t => {
  const { origin, db, dataDir } = await startTestServer(t, {
    push2Diagnostic: { enabled: true, fqdn },
  });
  const owner = "1000000000000000001";
  const guest = "1000000000000000002";
  const outsider = "1000000000000000003";
  const users = [[owner, "Owner", "partyOwnerPushToken"],
    [guest, "Guest", "partyGuestPushToken"],
    [outsider, "Outsider", "partyOutsiderPushToken"]];
  const bindings = {};
  for (const [id, onlineId, token] of users) {
    db.prepare("INSERT INTO users(accountId,onlineId,lastOnlineDate) VALUES (?,?,?)")
      .run(id, onlineId, new Date().toISOString());
    bindings[createHash("sha256").update(token).digest("hex")] = id;
  }
  await writeFile(path.join(dataDir, "np_token_bindings.json"), JSON.stringify({ tokens: bindings }));
  const ownerSocket = await attempt(origin, users[0][2]);
  const guestSocket = await attempt(origin, users[1][2]);
  const outsiderSocket = await attempt(origin, users[2][2]);
  for (const opened of [ownerSocket, guestSocket, outsiderSocket]) assert.equal(opened.status, 101);
  t.after(() => [ownerSocket, guestSocket, outsiderSocket].forEach(opened => opened.socket.terminate()));
  let outsiderFrames = 0;
  outsiderSocket.socket.on("message", () => outsiderFrames++);
  const send = (id, token, pathname, method, body) => fetch(origin + pathname, {
    method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const ownerContext = "00000000-0000-4000-8000-000000000003";
  const guestContext = "00000000-0000-4000-8000-00000000001f";
  const created = await send(owner, users[0][2], "/np/sessionManager/v2/partySessions", "POST", {
    v2PartySessions: [{ visibilityType: "PUBLIC", joinableUserType: "ANYONE", sessionType: "ROOM", members: [{
      accountId: "me", platform: "PS5", pushContexts: [{ contextId: ownerContext }],
    }] }],
  });
  assert.equal(created.status, 200);
  const sessionId = (await created.json()).v2PartySessions[0].sessionId;
  const base = `/np/sessionManager/v2/partySessions/${sessionId}`;
  const ownerJoinEvent = once(ownerSocket.socket, "message");
  const guestJoinEvent = once(guestSocket.socket, "message");
  const joined = await send(guest, users[1][2], base + "/members/me", "POST", {
    members: [{ accountId: "me", platform: "PS5", voiceChatActivated: true,
      pushContexts: [{ contextId: guestContext }] }],
  });
  assert.equal(joined.status, 200);
  const ownerRaw = (await ownerJoinEvent)[0].toString();
  const guestRaw = (await guestJoinEvent)[0].toString();
  assert.match(ownerRaw, /"accountId":1000000000000000001/);
  assert.match(guestRaw, /"accountId":1000000000000000002/);
  const ownerEvent = JSON.parse(ownerRaw);
  const guestEvent = JSON.parse(guestRaw);
  assert.equal(ownerEvent.dataType, "psn:sessionManager:sys:v2:ps:members:created");
  assert.equal(ownerEvent.body.data.sessionId, sessionId);
  assert.equal(ownerEvent.body.data.members[0].accountId, guest);
  assert.equal(ownerEvent.body.data.members[0].platform, "PROSPERO");
  assert.equal(ownerEvent.body.data.members[0].voiceChatActivated, true);
  assert.equal(ownerEvent.contexts[0].contextId, ownerContext);
  assert.equal(ownerEvent.contexts[0].sequenceNumber, 1);
  assert.equal(guestEvent.contexts[0].sequenceNumber, 1);
  assert.equal(outsiderFrames, 0);

  const guestMessageEvent = once(guestSocket.socket, "message");
  const message = await send(owner, users[0][2], base + "/customMessage", "POST", {
    to: [{ accountId: guest, platform: "PS5" }], channel: "test:voice",
    payload: "SDP test payload",
  });
  assert.equal(message.status, 200);
  const messageEvent = JSON.parse((await guestMessageEvent)[0].toString());
  assert.equal(messageEvent.dataType, "psn:sessionManager:sys:v2:ps:customMessage:created");
  assert.deepEqual(messageEvent.body.data.customMessage,
    { channel: "test:voice", payload: "SDP test payload" });
  assert.deepEqual(messageEvent.body.data.owner,
    { accountId: owner, platform: "PROSPERO", onlineId: "Owner" });
  assert.equal(messageEvent.contexts[0].sequenceNumber, 2);

  const guestNoSeqEvent = once(guestSocket.socket, "message");
  const noSeq = await send(owner, users[0][2], base + "/customMessage", "POST", {
    to: [{ accountId: guest, platform: "PS5" }], channel: "test:voice",
    payload: "unsequenced signal", withoutSequenceNumber: true,
  });
  assert.equal(noSeq.status, 200);
  const noSeqEvent = JSON.parse((await guestNoSeqEvent)[0].toString());
  assert.equal(noSeqEvent.dataType,
    "psn:sessionManager:sys:v2:ps:customMessage:noSeq:created");
  assert.equal(Object.hasOwn(noSeqEvent, "contexts"), false);
  assert.equal(noSeqEvent.body.data.customMessage.payload, "unsequenced signal");
  assert.deepEqual(noSeqEvent.body.data.owner,
    { accountId: owner, platform: "PROSPERO", onlineId: "Owner" });

  const ownerNoSeqEvent = once(ownerSocket.socket, "message");
  const reply = await send(guest, users[1][2], base + "/customMessage", "POST", {
    to: [{ accountId: owner, platform: "PS5" }], channel: "test:voice",
    payload: "guest-to-owner signal", withoutSequenceNumber: true,
  });
  assert.equal(reply.status, 200);
  const replyEvent = JSON.parse((await ownerNoSeqEvent)[0].toString());
  assert.equal(replyEvent.dataType,
    "psn:sessionManager:sys:v2:ps:customMessage:noSeq:created");
  assert.equal(replyEvent.body.data.customMessage.payload, "guest-to-owner signal");
  assert.deepEqual(replyEvent.body.data.owner,
    { accountId: guest, platform: "PROSPERO", onlineId: "Guest" });

  const denied = await send(owner, users[0][2], base + "/customMessage", "POST", {
    to: [{ accountId: outsider, platform: "PS5" }], channel: "test:voice", payload: "private",
  });
  assert.equal(denied.status, 403);
  assert.equal(outsiderFrames, 0);
  const saved = JSON.parse(await readFile(path.join(dataDir, "party_state.json"), "utf8"));
  assert.equal(saved.pushSequences[ownerContext], 1);
  assert.equal(saved.pushSequences[guestContext], 2);
});

test("late Push2 subscriber receives queued party event only while still a member", async t => {
  const { origin, db, dataDir } = await startTestServer(t, {
    push2Diagnostic: { enabled: true, fqdn },
  });
  const owner = "1000000000000000001";
  const guest = "1000000000000000002";
  const ownerToken = "queueOwnerToken";
  const guestToken = "queueGuestToken";
  for (const [id, name] of [[owner, "Owner"], [guest, "Guest"]]) {
    db.prepare("INSERT INTO users(accountId,onlineId,lastOnlineDate) VALUES (?,?,?)")
      .run(id, name, new Date().toISOString());
  }
  const digest = token => createHash("sha256").update(token).digest("hex");
  await writeFile(path.join(dataDir, "np_token_bindings.json"), JSON.stringify({ tokens: {
    [digest(ownerToken)]: owner, [digest(guestToken)]: guest,
  } }));
  const send = (token, pathname, method, body) => fetch(origin + pathname, {
    method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const ownerContext = "00000000-0000-4000-8000-000000000020";
  const created = await send(ownerToken, "/np/sessionManager/v2/partySessions", "POST", {
    v2PartySessions: [{ visibilityType: "PUBLIC", joinableUserType: "ANYONE", members: [{
      accountId: "me", platform: "PS5", pushContexts: [{ contextId: ownerContext }],
    }] }],
  });
  assert.equal(created.status, 200);
  const sessionId = (await created.json()).v2PartySessions[0].sessionId;
  const base = `/np/sessionManager/v2/partySessions/${sessionId}`;
  const joined = await send(guestToken, base + "/members/me", "POST", {
    members: [{ accountId: "me", platform: "PS5" }],
  });
  assert.equal(joined.status, 200);
  const first = new WebSocket(origin.replace(/^http/, "ws") + route, ["np-pushpacket"], {
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  t.after(() => first.terminate());
  const firstMessage = once(first, "message");
  await once(first, "open");
  const event = JSON.parse((await firstMessage)[0].toString());
  assert.equal(event.dataType, "psn:sessionManager:sys:v2:ps:members:created");
  assert.equal(event.body.data.members[0].accountId, guest);
  first.close();
  await once(first, "close");

  // Queue signaling, then remove the recipient before they subscribe.
  const queued = await send(guestToken, base + "/customMessage", "POST", {
    to: [{ accountId: owner, platform: "PS5" }],
    channel: "test:voice", payload: "stale offer",
  });
  assert.equal(queued.status, 200);
  const ownerMember = await send(ownerToken, base + "/members/me", "DELETE");
  assert.equal(ownerMember.status, 200);
  const second = new WebSocket(origin.replace(/^http/, "ws") + route, ["np-pushpacket"], {
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  t.after(() => second.terminate());
  let frames = 0;
  second.on("message", () => frames++);
  await once(second, "open");
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(frames, 0);
});

test("Push2 upgrades are rate limited per source", async t => {
  const { origin } = await startTestServer(t, { push2Diagnostic: { enabled: true, fqdn } });
  const one = { "X-Real-IP": "192.0.2.10" };
  const two = { "X-Real-IP": "192.0.2.11" };
  for (let i = 0; i < 12; i++) assert.equal((await attempt(origin, null, undefined, one)).status, 401);
  assert.equal((await attempt(origin, null, undefined, one)).status, 429);
  assert.equal((await attempt(origin, null, undefined, two)).status, 401);
});

test("Push2 closes a peer that exceeds the diagnostic frame rate", async t => {
  const { origin, db, dataDir } = await startTestServer(t, {
    push2Diagnostic: { enabled: true, fqdn },
  });
  const accountId = "1000000000000000001";
  const token = "rateBoundToken1";
  db.prepare("INSERT INTO users(accountId,onlineId,lastOnlineDate) VALUES (?,?,?)")
    .run(accountId, "RateTester", new Date().toISOString());
  await writeFile(path.join(dataDir, "np_token_bindings.json"), JSON.stringify({ tokens: {
    [createHash("sha256").update(token).digest("hex")]: accountId,
  } }));
  const accepted = await attempt(origin, token);
  assert.equal(accepted.status, 101);
  t.after(() => accepted.socket.terminate());
  const closed = once(accepted.socket, "close");
  for (let i = 0; i < 121; i++) accepted.socket.send("x");
  assert.equal((await closed)[0], 1008);
});
