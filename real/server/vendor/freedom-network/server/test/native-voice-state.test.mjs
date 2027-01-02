import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { startTestServer } from "./helpers.mjs";
import { createFreedom } from "../server.mjs";

test("native party voice resources survive polls and a server restart", async t => {
  const { origin, db, dataDir, logDir } = await startTestServer(t);
  const owner = "1000000000000000001";
  const guest = "1000000000000000002";
  const outsider = "1000000000000000003";
  const users = db.prepare("INSERT INTO users(accountId, onlineId, lastOnlineDate) VALUES (?, ?, ?)");
  for (const [id, name] of [[owner, "Owner"], [guest, "Guest"], [outsider, "Outsider"]]) {
    users.run(id, name, new Date().toISOString());
  }
  const tokens = new Map([[owner, "voiceOwnerToken"], [guest, "voiceGuestToken"], [outsider, "voiceOutsiderToken"]]);
  const hash = token => createHash("sha256").update(token).digest("hex");
  writeFileSync(path.join(dataDir, "np_token_bindings.json"), JSON.stringify({
    tokens: Object.fromEntries([...tokens].map(([id, token]) => [hash(token), id])),
  }));
  const send = (base, account, route, method = "GET", body) => fetch(base + route, {
    method,
    headers: {
      Authorization: `Bearer ${tokens.get(account)}`,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  const create = await send(origin, owner, "/np/sessionManager/v2/partySessions", "POST", {
    v2PartySessions: [{ visibilityType: "PUBLIC", joinableUserType: "ANYONE", sessionType: "ROOM", members: [{ accountId: "me", platform: "PS5" }] }],
  });
  assert.equal(create.status, 200);
  const party = (await create.json()).v2PartySessions[0];
  const base = `/np/sessionManager/v2/partySessions/${party.sessionId}`;
  assert.deepEqual(party.bridges, []);
  assert.deepEqual(party.voiceChatChannels, []);

  const join = await send(origin, guest, `${base}/members/me`, "POST", {
    members: [{ accountId: "me", platform: "PS5" }],
  });
  assert.equal(join.status, 200);
  assert.equal((await join.json()).v2PartySessions[0].members.length, 2);
  assert.equal((await send(origin, outsider, `${base}/bridges`)).status, 403);
  assert.equal((await send(origin, outsider, `${base}/voiceChatChannels`)).status, 403);

  const bridgeId = "00000000-0000-4000-8000-000000000018";
  const bridgePost = await send(origin, owner, `${base}/bridges`, "POST", {
    bridges: [{ bridgeId, bridgeToken: "bridge-token" }],
  });
  assert.equal(bridgePost.status, 200);
  const bridge = (await bridgePost.json()).bridges[0];
  assert.equal(bridge.bridgeId, bridgeId);
  assert.equal(bridge.bridgeToken, "bridge-token");
  assert.equal(typeof bridge.bridgeEtag, "string");

  const channelPost = await send(origin, owner, `${base}/voiceChatChannels`, "POST", {
    voiceChatChannelName: "party",
    channelType: "PARTY",
    channelMemberCapacity: 16,
  });
  assert.equal(channelPost.status, 200);
  const channel = (await channelPost.json()).voiceChatChannels[0];
  assert.match(channel.voiceChatChannelId, /^[0-9a-f-]{36}$/);
  assert.deepEqual((await (await send(origin, guest, `${base}/bridges`)).json()).bridges, [bridge]);
  assert.deepEqual((await (await send(origin, guest, `${base}/voiceChatChannels`)).json()).voiceChatChannels, [channel]);
  const session = (await (await send(origin, guest, base)).json()).v2PartySessions[0];
  assert.deepEqual(session.bridges, [bridge]);
  assert.deepEqual(session.voiceChatChannels, [channel]);
  const outsiderView = (await (await send(origin, outsider, base)).json()).v2PartySessions[0];
  assert.equal(outsiderView.sessionId, party.sessionId);
  assert.deepEqual(outsiderView.bridges, []);
  assert.deepEqual(outsiderView.voiceChatChannels, []);
  const outsiderList = (await (await send(origin, outsider, "/v1/sessions/partySessions")).json()).sessions;
  assert.deepEqual(outsiderList[0].bridges, []);
  assert.equal((await send(origin, outsider, `/v1/sessions/partySessions/${party.sessionId}/bridge`)).status, 403);

  const memberPost = await send(origin, guest, `${base}/voiceChatChannels/${channel.voiceChatChannelId}/members/me.me`, "POST", {
    voiceChatChannelMemberToken: "guest-member-token",
  });
  assert.equal(memberPost.status, 200);
  const member = await memberPost.json();
  assert.equal(member.accountId, guest);
  assert.equal(member.voiceChatChannelMemberToken, "guest-member-token");
  assert.equal(readFileSync(path.join(logDir, "np_requests.jsonl"), "utf8").includes("guest-member-token"), false);
  const memberList = await send(origin, owner, `${base}/voiceChatChannels/${channel.voiceChatChannelId}/members`);
  assert.deepEqual((await memberList.json()).members, [member]);

  const invalidUpdate = await send(origin, owner, `${base}/voiceChatChannels/${channel.voiceChatChannelId}`, "PATCH", {
    channelType: "GAME",
  });
  assert.equal(invalidUpdate.status, 400);
  const update = await send(origin, owner, `${base}/voiceChatChannels/${channel.voiceChatChannelId}`, "PATCH", {
    voiceChatChannelActivated: false,
  });
  assert.equal(update.status, 200);
  const updatedChannel = (await update.json()).voiceChatChannels[0];
  assert.equal(updatedChannel.voiceChatChannelActivated, false);
  const bridgeUpdate = await send(origin, owner, `${base}/bridges/${bridgeId}`, "PATCH", { bridgeToken: "new-token" });
  assert.equal(bridgeUpdate.status, 200);
  const updatedBridge = (await bridgeUpdate.json()).bridge;
  assert.equal(updatedBridge.bridgeToken, "new-token");

  const saved = JSON.parse(readFileSync(path.join(dataDir, "party_state.json"), "utf8"));
  assert.deepEqual(saved.sessions[0].bridges, [updatedBridge]);
  assert.deepEqual(saved.sessions[0].voiceChatChannels, [updatedChannel]);
  const restored = createFreedom({ dataDir, logDir: path.join(dataDir, "restart-logs"), inviteCode: "" });
  try {
    restored.server.listen(0, "127.0.0.1");
    await once(restored.server, "listening");
    const restoredOrigin = `http://127.0.0.1:${restored.server.address().port}`;
    const afterRestart = (await (await send(restoredOrigin, guest, base)).json()).v2PartySessions[0];
    assert.deepEqual(afterRestart.bridges, [updatedBridge]);
    assert.deepEqual(afterRestart.voiceChatChannels, [updatedChannel]);
  } finally {
    await restored.close();
  }

  assert.equal((await send(origin, owner, `${base}/voiceChatChannels/${channel.voiceChatChannelId}`, "DELETE")).status, 200);
  assert.equal((await send(origin, owner, `${base}/bridges/${bridgeId}`, "DELETE")).status, 200);
  const cleared = (await (await send(origin, owner, base)).json()).v2PartySessions[0];
  assert.deepEqual(cleared.bridges, []);
  assert.deepEqual(cleared.voiceChatChannels, []);
});
