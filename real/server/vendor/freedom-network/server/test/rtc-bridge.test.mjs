import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { startTestServer } from "./helpers.mjs";
import { createFreedom } from "../server.mjs";

test("native rtcBridge requires known hosting metadata and persists pending peers without SDP", async t => {
  const { origin, db, dataDir, logDir } = await startTestServer(t);
  const owner = "1000000000000000001";
  const outsider = "1000000000000000002";
  db.prepare("INSERT INTO users(accountId, onlineId, lastOnlineDate) VALUES (?, ?, ?)")
    .run(owner, "Owner", new Date().toISOString());
  db.prepare("INSERT INTO users(accountId, onlineId, lastOnlineDate) VALUES (?, ?, ?)")
    .run(outsider, "Outsider", new Date().toISOString());
  const ownerToken = "rtcOwnerToken";
  const outsiderToken = "rtcOutsiderToken";
  const digest = token => createHash("sha256").update(token).digest("hex");
  writeFileSync(path.join(dataDir, "np_token_bindings.json"), JSON.stringify({ tokens: {
    [digest(ownerToken)]: owner, [digest(outsiderToken)]: outsider,
  } }));
  const send = (base, route, method = "GET", body, token = ownerToken, extraHeaders = {}) => fetch(base + route, {
    method, headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...extraHeaders,
    }, body: body === undefined ? undefined : JSON.stringify(body),
  });

  const rtcBase = "/np/rtcBridge/v1/bridges";
  assert.equal((await send(origin, rtcBase, "POST", {}, null)).status, 401);
  assert.equal((await send(origin, "/v1/bridges", "POST", {}, null)).status, 401);
  const create = await send(origin, "/np/sessionManager/v2/partySessions", "POST", {
    v2PartySessions: [{ members: [{ accountId: "me", platform: "PS5" }] }],
  });
  assert.equal(create.status, 200);
  const sessionId = (await create.json()).v2PartySessions[0].sessionId;
  const partyBase = `/np/sessionManager/v2/partySessions/${sessionId}`;
  const v1Sessions = "/np/sessionManager/v1/sessions/partySessions";
  assert.equal((await send(origin, v1Sessions, "GET", undefined, null)).status, 401);
  assert.equal((await send(origin, "/np/sessionManager/v1/playerSessions/test", "GET", undefined, null)).status, 401);
  assert.equal((await send(origin, "/np/sessionManager/v1/playerSessions/test")).status, 200);
  const listedV1 = await send(origin, v1Sessions);
  assert.equal(listedV1.status, 200);
  assert.equal((await listedV1.json()).sessions[0].sessionId, sessionId);
  const bridgeId = "00000000-0000-4000-8000-000000000021";
  const bridgeToken = "test-bridge-token";
  const bridgeHeader = { "X-PSN-BRIDGE-TOKEN": bridgeToken };
  const bridgePost = await send(origin, `${partyBase}/bridges`, "POST", {
    bridges: [{ bridgeId, bridgeToken }],
  });
  assert.equal(bridgePost.status, 200);
  const peersPath = `${rtcBase}/${bridgeId}/peers`;
  assert.equal((await send(origin, rtcBase, "POST", {})).status, 503);
  assert.equal((await send(origin, peersPath, "POST", {})).status, 403);
  assert.equal((await send(origin, peersPath, "POST", {}, ownerToken, { "X-PSN-BRIDGE-TOKEN": "wrong" })).status, 403);
  assert.equal((await send(origin, peersPath, "POST", {}, ownerToken, bridgeHeader)).status, 503);
  assert.equal((await send(origin, peersPath, "POST", {}, outsiderToken, bridgeHeader)).status, 403);
  assert.equal((await send(origin, peersPath, "POST", {}, null)).status, 401);
  assert.deepEqual(JSON.parse(readFileSync(path.join(dataDir, "party_state.json"), "utf8")).rtcBridgePeers, []);

  // This value is supplied by the test's bridge record; the server does not
  // guess a console hosting enum or fabricate a media offer.
  const hostingType = "TEST_SUPPLIED_HOSTING_TYPE";
  const bridgePatch = await send(origin, `${partyBase}/bridges/${bridgeId}`, "PATCH", { bridgeHostingType: hostingType });
  assert.equal(bridgePatch.status, 200);
  const nativeBridge = await send(origin, rtcBase, "POST", {});
  assert.equal(nativeBridge.status, 200);
  assert.deepEqual(await nativeBridge.json(), { bridge: {
    bridgeId, bridgeToken, bridgeHostingType: hostingType,
  } });

  assert.equal((await send(origin, peersPath, "POST", {})).status, 403);
  assert.equal((await send(origin, peersPath, "POST", {}, ownerToken, { "X-PSN-BRIDGE-TOKEN": "wrong" })).status, 403);
  const created = await send(origin, peersPath, "POST", {}, ownerToken, bridgeHeader);
  assert.equal(created.status, 201);
  const peer = (await created.json()).peer;
  assert.match(peer.peerId, /^[0-9a-f-]{36}$/);
  assert.equal(peer.bridgeHostingType, hostingType);
  assert.equal(Object.hasOwn(peer, "offer"), false);
  const retry = await send(origin, peersPath, "POST", {}, ownerToken, bridgeHeader);
  assert.deepEqual((await retry.json()).peer, peer);
  const peerPath = `${peersPath}/${peer.peerId}`;
  assert.deepEqual((await (await send(origin, peerPath)).json()).peer, peer);
  assert.equal((await send(origin, `${peerPath}/offer`, "POST", { mediaTypes: ["audio"] })).status, 503);
  const privateSdp = "PRIVATE_SDP_SHOULD_NOT_BE_LOGGED";
  assert.equal((await send(origin, `${peerPath}/answer`, "POST", { answer: { sdp: privateSdp } })).status, 503);
  assert.equal((await send(origin, `${peerPath}/answer`, "POST", { answer: { sdp: privateSdp } }, outsiderToken)).status, 403);
  assert.equal((await send(origin, `${partyBase}/customMessage`, "POST", {
    to: [], channel: "miranda:12", payload: privateSdp,
  })).status, 200);
  assert.equal((await send(origin, `${peerPath}/msids`, "POST", { sdp: privateSdp })).status, 501);
  assert.equal((await send(origin, "/api/rtc_bridge/unknown/offer", "POST", { sdp: privateSdp })).status, 501);
  assert.equal((await send(origin, "/api/rtc_bridge/unknown/offer", "POST", { sdp: privateSdp }, null)).status, 401);
  const requestLog = readFileSync(path.join(logDir, "np_requests.jsonl"), "utf8");
  assert.equal(requestLog.includes(privateSdp), false);
  assert.equal(requestLog.includes(bridgeToken), false);

  const saved = JSON.parse(readFileSync(path.join(dataDir, "party_state.json"), "utf8"));
  assert.equal(saved.rtcBridgePeers.length, 1);
  assert.equal(saved.rtcBridgePeers[0].state, "pending");
  assert.equal(saved.rtcBridgePeers[0].offer, undefined);
  const restored = createFreedom({ dataDir, logDir: path.join(dataDir, "restart-logs"), inviteCode: "" });
  try {
    restored.server.listen(0, "127.0.0.1");
    await once(restored.server, "listening");
    const restoredOrigin = `http://127.0.0.1:${restored.server.address().port}`;
    assert.deepEqual((await (await send(restoredOrigin, peerPath)).json()).peer, peer);
  } finally {
    await restored.close();
  }

  assert.equal((await send(origin, `${partyBase}/bridges/${bridgeId}`, "DELETE")).status, 200);
  const cleaned = JSON.parse(readFileSync(path.join(dataDir, "party_state.json"), "utf8"));
  assert.deepEqual(cleaned.rtcBridgePeers, []);
});
