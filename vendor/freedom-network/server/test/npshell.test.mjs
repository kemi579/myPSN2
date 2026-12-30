import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { startTestServer } from "./helpers.mjs";
import { createFreedom } from "../server.mjs";

test("console universal search finds Freedom players and requires a bound session", async t => {
  const { origin, db, dataDir } = await startTestServer(t);
  const users = [
    ["1000000000000000001", "Searcher"],
    ["1000000000000000002", "FreedomBot"],
    ["1000000000000000003", "freedomFan"],
    ["1000000000000000004", "ExampleFriend"],
  ];
  const insert = db.prepare("INSERT INTO users(accountId,onlineId,lastOnlineDate) VALUES (?,?,?)");
  for (const [id, name] of users) insert.run(id, name, new Date().toISOString());
  const token = "searchTestBoundToken";
  const digest = createHash("sha256").update(token).digest("hex");
  writeFileSync(path.join(dataDir, "np_token_bindings.json"), JSON.stringify({ tokens: { [digest]: users[0][0] } }));
  const body = { searchTerm: "freedom", domainRequests: [{ domain: "SocialAllAccounts", pagination: { pageSize: 10 }, socialSearchParams: { strictGrouping: true } }] };
  const send = authorization => fetch(origin + "/api/search/v1/universalSearch", {
    method: "POST", headers: { "Content-Type": "application/json", ...(authorization ? { Authorization: authorization } : {}) },
    body: JSON.stringify(body),
  });
  assert.equal((await send(null)).status, 401);
  const response = await send(`Bearer ${token}`);
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.prefix, "freedom");
  assert.equal(result.domainResponses[0].totalResultCount, 2);
  assert.deepEqual(result.domainResponses[0].results.map(item => item.socialMetadata.onlineId), ["FreedomBot", "freedomFan"]);
  assert.ok(result.domainResponses[0].results.every(item => item.socialMetadata.avatarUrl.includes(item.socialMetadata.accountId)));
});

test("console friends route variants return the same account ID list", async t => {
  const { origin, db } = await startTestServer(t);
  const owner = "1000000000000000001";
  const friend = "1000000000000000002";
  const timestamp = new Date().toISOString();
  const addUser = db.prepare("INSERT INTO users(accountId, onlineId, lastOnlineDate) VALUES (?, ?, ?)");
  addUser.run(owner, "Owner", timestamp);
  addUser.run(friend, "Friend", timestamp);
  db.prepare("INSERT INTO relationships(sender, recipient, accepted) VALUES (?, ?, 1)").run(owner, friend);

  const routes = [
    "/api/userProfile/v1/internal/users/me/friends",
    "/api/userProfile/v1/users/me/friends",
    `/api/userProfile/v1/users/${owner}/friends`,
    "/np/userProfile/v1/users/me/friends",
    "/api/userProfile/v1/users/local_268435456/friends",
    "/api/userProfile/v2/internal/users/me/friends?limit=100&offset=0&order=availability%2BrealName%2BonlineId&platforms=PS4%2CPS5%2CPSPC%2CMOBILE_APP",
  ];
  for (const route of routes) {
    const response = await fetch(origin + route);
    assert.equal(response.status, 200, route);
    assert.deepEqual(await response.json(), { friends: [friend], totalItemCount: 1 }, route);
  }

  const profilesResponse = await fetch(origin + `/api/userProfile/v1/internal/users/profiles?accountIds=${friend}`);
  assert.equal(profilesResponse.status, 200);
  const profiles = await profilesResponse.json();
  assert.deepEqual(Object.keys(profiles), [friend]);
  assert.equal(profiles[friend].onlineId, "Friend");

  const presencesResponse = await fetch(origin + `/api/userProfile/v1/internal/users/basicPresences?type=primary&accountIds=${friend}`);
  assert.equal(presencesResponse.status, 200);
  const presences = await presencesResponse.json();
  assert.deepEqual(Object.keys(presences), [friend]);
  assert.equal(presences[friend].basicPresence.primaryPlatformInfo.platform, "PS5");
});

test("RNPS Friends detail routes return individual profile, presence and relation", async t => {
  const { origin, db } = await startTestServer(t);
  const owner = "1000000000000000001";
  const friend = "1000000000000000002";
  const mutual = "1000000000000000003";
  const timestamp = new Date().toISOString();
  const addUser = db.prepare("INSERT INTO users(accountId, onlineId, onlineStatus, lastOnlineDate) VALUES (?, ?, ?, ?)");
  addUser.run(owner, "Owner", "online", timestamp);
  addUser.run(friend, "Friend", "online", timestamp);
  addUser.run(mutual, "Mutual", "offline", timestamp);
  const addFriendship = db.prepare("INSERT INTO relationships(sender, recipient, accepted) VALUES (?, ?, 1)");
  addFriendship.run(owner, friend);
  addFriendship.run(owner, mutual);
  addFriendship.run(friend, mutual);

  const profileResponse = await fetch(origin + `/api/userProfile/v1/internal/users/${friend}/profiles?languageSet=set2`);
  assert.equal(profileResponse.status, 200);
  const profile = await profileResponse.json();
  assert.equal(profile.onlineId, "Friend");
  assert.equal(profile.accountId, friend);
  assert.equal(profile.isMe, false);
  assert.deepEqual(profile.avatars.map(avatar => avatar.size), ["s", "m", "l", "xl"]);
  assert.ok(profile.avatars.every(avatar => avatar.url === profile.avatars[0].url));
  assert.equal(new URL(profile.avatars[0].url).host, "server.example.invalid");

  for (const query of ["platforms=PS4%2CPS5%2CPSPC%2CMOBILE_APP&type=primary", "platforms=PS5&type=platform"]) {
    const presenceResponse = await fetch(origin + `/api/userProfile/v2/internal/users/${friend}/basicPresences?${query}`);
    assert.equal(presenceResponse.status, 200);
    const presence = await presenceResponse.json();
    assert.deepEqual(Object.keys(presence), ["basicPresence"]);
    assert.equal(presence.basicPresence.primaryPlatformInfo.onlineStatus, "online");
    assert.equal(presence.basicPresence.primaryPlatformInfo.platform, "PS5");
  }

  const summaryResponse = await fetch(origin + `/api/userProfile/v1/internal/users/me/friends/${friend}/summary?accountIds=${friend}`);
  assert.equal(summaryResponse.status, 200);
  assert.deepEqual(await summaryResponse.json(), {
    friendRelation: "friend", personalDetailSharing: "none", friendsCount: 2, mutualFriendsCount: 1,
  });
});

test("NP profile avatar URLs deliver PNG and use per-account images when present", async t => {
  const { origin, db, dataDir } = await startTestServer(t);
  const owner = "1000000000000000001";
  const friend = "1000000000000000002";
  const timestamp = new Date().toISOString();
  const addUser = db.prepare("INSERT INTO users(accountId, onlineId, lastOnlineDate) VALUES (?, ?, ?)");
  addUser.run(owner, "Owner", timestamp);
  addUser.run(friend, "Friend", timestamp);

  async function avatarFor(id) {
    const response = await fetch(origin + `/api/userProfile/v1/internal/users/${id}/profiles`);
    assert.equal(response.status, 200);
    const profile = await response.json();
    assert.deepEqual(profile.avatars.map(avatar => avatar.size), ["s", "m", "l", "xl"]);
    assert.ok(profile.avatars.every(avatar => avatar.url === profile.avatars[0].url));
    const url = new URL(profile.avatars[0].url);
    assert.equal(url.protocol, "https:");
    assert.equal(url.host, "server.example.invalid");
    assert.equal(url.pathname, `/api/userProfile/v1/avatars/${id}.png`);
    return origin + url.pathname;
  }

  const ownerUrl = await avatarFor(owner);
  const friendUrl = await avatarFor(friend);
  const ownerResponse = await fetch(ownerUrl);
  const friendResponse = await fetch(friendUrl);
  assert.equal(ownerResponse.status, 200);
  assert.equal(ownerResponse.headers.get("content-type"), "image/png");
  const ownerImage = Buffer.from(await ownerResponse.arrayBuffer());
  const friendImage = Buffer.from(await friendResponse.arrayBuffer());
  assert.equal(Number(ownerResponse.headers.get("content-length")), ownerImage.length);
  assert.deepEqual(ownerImage.subarray(0, 8), Buffer.from("89504e470d0a1a0a", "hex"));
  assert.notDeepEqual(friendImage, ownerImage);

  mkdirSync(path.join(dataDir, "avatars"));
  writeFileSync(path.join(dataDir, "avatars", `${friend}.png`), ownerImage);
  const customResponse = await fetch(friendUrl);
  assert.equal(customResponse.headers.get("content-type"), "image/png");
  assert.deepEqual(Buffer.from(await customResponse.arrayBuffer()), ownerImage);
  const headResponse = await fetch(friendUrl, { method: "HEAD" });
  assert.equal(headResponse.status, 200);
  assert.equal(Number(headResponse.headers.get("content-length")), ownerImage.length);
  assert.equal((await headResponse.arrayBuffer()).byteLength, 0);

  writeFileSync(path.join(dataDir, "avatars", `${friend}.png`), Buffer.from("invalid image"));
  const fallbackResponse = await fetch(friendUrl);
  assert.deepEqual(Buffer.from(await fallbackResponse.arrayBuffer()), friendImage);

  const missingResponse = await fetch(origin + "/api/userProfile/v1/avatars/2000000000000000011.png");
  assert.equal(missingResponse.status, 404);
});

test("NP request logs omit bearer credentials", async t => {
  const { origin, logDir } = await startTestServer(t);
  const secret = "Bearer freedom_vsh_tok";
  const response = await fetch(origin + "/api/subscriptions/v2/users/me/services/pssubscriptions", {
    headers: { Authorization: secret },
  });
  assert.equal(response.status, 200);
  const log = readFileSync(path.join(logDir, "np_requests.jsonl"), "utf8");
  assert.equal(log.includes(secret), false);
  const telemetry = await fetch(origin + "/api/telemetry/v1/hasher/hash/openpsid", {
    method: "POST", headers: { Authorization: "Bearer", "Content-Type": "application/json" },
    body: "[]",
  });
  assert.equal(telemetry.status, 200);
});

test("Freedom cloud-save feature check requires a bound console and returns native authorization", async t => {
  const { origin, db, dataDir } = await startTestServer(t);
  const accountId = "1000000000000000001";
  const token = "cloudSaveFeatureToken";
  db.prepare("INSERT INTO users(accountId,onlineId,lastOnlineDate) VALUES (?,?,?)")
    .run(accountId, "CloudSaver", new Date().toISOString());
  const digest = createHash("sha256").update(token).digest("hex");
  writeFileSync(path.join(dataDir, "np_token_bindings.json"),
    JSON.stringify({ tokens: { [digest]: accountId } }));
  const route = origin + "/np/subscriptions/v2/users/me/premium?feature=cloudsavedata";
  assert.equal((await fetch(route)).status, 401);
  const response = await fetch(route, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { authorization: true });
  const migrationRoute = origin + "/np/saveDataCloudOrganizer/v1/users/me/migration/eligibility";
  assert.equal((await fetch(migrationRoute)).status, 401);
  const migration = await fetch(migrationRoute,
    { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(migration.status, 200);
  assert.deepEqual(await migration.json(), { migrationEligible: false });
  for (const appRoute of ["/np/saveDataWebApi2/v1/users/me/apps",
                          "/api/v1/users/me/apps?summaryOnly=true"]) {
    assert.equal((await fetch(origin + appRoute)).status, 401);
    assert.equal((await fetch(origin + appRoute,
      { headers: { Authorization: `Bearer ${token}` } })).status, 404);
  }
  const writeRoute = origin + "/np/saveDataWebApi2/v1/users/me/apps/PPSA38500";
  assert.equal((await fetch(writeRoute, { method: "PUT", body: "{}" })).status, 401);
  assert.equal((await fetch(writeRoute, { method: "PUT", body: "{}",
    headers: { Authorization: `Bearer ${token}` } })).status, 501);
  assert.equal((await fetch(writeRoute + "/dir/SLOT0/sync/1/data",
    { headers: { Authorization: `Bearer ${token}` } })).status, 404);
});


test("native party invitations are persisted and visible only to their recipient", async t => {
  const { origin, db, dataDir } = await startTestServer(t);
  const owner = "1000000000000000001";
  const recipient = "1000000000000000003";
  const outsider = "1000000000000000002";
  const timestamp = new Date().toISOString();
  const addUser = db.prepare("INSERT INTO users(accountId, onlineId, lastOnlineDate) VALUES (?, ?, ?)");
  addUser.run(owner, "Owner", timestamp);
  addUser.run(recipient, "Recipient", timestamp);
  addUser.run(outsider, "Outsider", timestamp);
  const ownerToken = "ownerBoundTok12";
  const recipientToken = "recipientTok123";
  const outsiderToken = "outsiderTok1234";
  const digest = token => createHash("sha256").update(token).digest("hex");
  writeFileSync(path.join(dataDir, "np_token_bindings.json"), JSON.stringify({ tokens: {
    [digest(ownerToken)]: owner,
    [digest(recipientToken)]: recipient,
    [digest(outsiderToken)]: outsider,
  } }));
  const send = (route, method = "GET", body, token = ownerToken) => fetch(origin + route, {
    method, headers: {
      Authorization: `Bearer ${token}`,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  for (const headers of [{}, { Authorization: "Bearer freedom_vsh_tok" }, { Authorization: "Bearer" }]) {
    const list = await fetch(origin + "/np/sessionManager/v2/users/me/partySessions", { headers });
    assert.equal(list.status, 401);
    const mirror = await fetch(origin + "/v1/sessions/partySessions", { headers });
    assert.equal(mirror.status, 401);
    const deniedCreate = await fetch(origin + "/np/sessionManager/v2/partySessions", {
      method: "POST", headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ v2PartySessions: [{ members: [{ accountId: "me", platform: "PS5" }] }] }),
    });
    assert.equal(deniedCreate.status, 401);
  }
  const forgedCreate = await send("/np/sessionManager/v2/partySessions", "POST", {
    v2PartySessions: [{ members: [{ accountId: recipient, platform: "PS5" }] }],
  });
  assert.equal(forgedCreate.status, 403);
  const create = await send("/np/sessionManager/v2/partySessions", "POST", {
    v2PartySessions: [{ sessionType: "ROOM", members: [{ accountId: "me", platform: "PS5" }] }],
  });
  assert.equal(create.status, 200);
  const sessionId = (await create.json()).v2PartySessions[0].sessionId;
  const inviteRoute = `/np/sessionManager/v2/partySessions/${sessionId}/invitations`;
  const deniedInvite = await fetch(origin + inviteRoute, {
    method: "POST", headers: { Authorization: "Bearer freedom_vsh_tok", "Content-Type": "application/json" },
    body: JSON.stringify({ invitationType: "NORMAL", invitations: [{ to: { accountId: recipient } }], invitationsToGroups: [] }),
  });
  assert.equal(deniedInvite.status, 401);
  const posted = await send(inviteRoute, "POST", {
    invitationType: "NORMAL", invitations: [{ to: { accountId: recipient } }], invitationsToGroups: [],
  });
  assert.equal(posted.status, 200);
  const response = await posted.json();
  assert.deepEqual(response.invitationsToGroups, []);
  assert.equal(response.invitations.length, 1);
  const invitationId = response.invitations[0].invitationId;
  assert.match(invitationId, /^[0-9a-f-]{36}$/);
  assert.equal(response.invitations[0].to.accountId, recipient);

  const recipientInbox = await send("/np/sessionManager/v2/users/me/partySessionsInvitations", "GET", null, recipientToken);
  assert.equal(recipientInbox.status, 200);
  const inbox = await recipientInbox.json();
  assert.deepEqual(inbox.invitations.map(i => i.invitationId), [invitationId]);
  assert.deepEqual(inbox.partySessionInvitations.map(i => i.invitationId), [invitationId]);
  assert.deepEqual(inbox.invitations[0].from.accountId, owner);
  assert.equal(inbox.invitations[0].from.onlineId, "Owner");
  assert.equal(inbox.invitations[0].sessionId, sessionId);
  assert.ok(Number.isFinite(Date.parse(inbox.invitations[0].receivedTimestamp)));
  const outsiderInbox = await send("/np/sessionManager/v2/users/me/partySessionsInvitations", "GET", null, outsiderToken);
  assert.deepEqual((await outsiderInbox.json()).invitations, []);
  const unauthorizedKick = await send(`/np/sessionManager/v2/partySessions/${sessionId}/members/${owner}`, "DELETE", null, outsiderToken);
  assert.equal(unauthorizedKick.status, 403);
  const unauthorizedPatch = await send(`/np/sessionManager/v2/partySessions/${sessionId}/members/me`, "PATCH", {}, outsiderToken);
  assert.equal(unauthorizedPatch.status, 403);
  const wrongJoin = await send("/np/sessionManager/v2/partySessions/00000000-0000-4000-8000-000000000019/members/me", "POST", {
    members: [{ accountId: "me", platform: "PS5" }],
  }, recipientToken);
  assert.equal(wrongJoin.status, 404);
  const spoofedInbox = await fetch(origin + "/np/sessionManager/v2/users/me/partySessionsInvitations", {
    headers: { Authorization: `Bearer ${outsiderToken}`, "x-freedom-account-id": recipient },
  });
  assert.deepEqual((await spoofedInbox.json()).invitations, []);

  const saved = JSON.parse(readFileSync(path.join(dataDir, "party_state.json"), "utf8"));
  assert.equal(saved.sessions[0].sessionId, sessionId);
  assert.deepEqual(saved.invitations.map(i => i.invitationId), [invitationId]);
  const restored = createFreedom({ dataDir, logDir: path.join(dataDir, "restart-logs"), inviteCode: "" });
  try {
    restored.server.listen(0, "127.0.0.1");
    await once(restored.server, "listening");
    const restoredOrigin = `http://127.0.0.1:${restored.server.address().port}`;
    const afterRestart = await fetch(restoredOrigin + "/np/sessionManager/v2/users/me/partySessionsInvitations", {
      headers: { Authorization: `Bearer ${recipientToken}` },
    });
    assert.deepEqual((await afterRestart.json()).invitations.map(i => i.invitationId), [invitationId]);
  } finally {
    await restored.close();
  }
  const deleteResponse = await send(`/np/sessionManager/v2/users/me/partySessionsInvitations/${invitationId}`, "DELETE", null, recipientToken);
  assert.equal(deleteResponse.status, 200);
  const afterDelete = await send("/np/sessionManager/v2/users/me/partySessionsInvitations", "GET", null, recipientToken);
  assert.deepEqual((await afterDelete.json()).invitations, []);
  const afterState = JSON.parse(readFileSync(path.join(dataDir, "party_state.json"), "utf8"));
  assert.equal(afterState.sessions[0].sessionId, sessionId);
  assert.deepEqual(afterState.invitations, []);
});

test("rewritten RNPS bundle URLs forward the original path and query", async t => {
  const { origin } = await startTestServer(t);
  const nativeFetch = globalThis.fetch;
  let upstreamUrl;
  globalThis.fetch = async url => {
    upstreamUrl = url;
    return new Response("bundle", { status: 200, headers: { "Content-Type": "application/octet-stream" } });
  };
  t.after(() => { globalThis.fetch = nativeFetch; });

  const response = await nativeFetch(origin + "/rnps/profile/bundles/13.60.00.07/rnps-profile.epkg?DeviceId=test&np_env=np");
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "bundle");
  assert.equal(upstreamUrl, "https://profile.rnps.dl.playstation.net/bundles/13.60.00.07/rnps-profile.epkg?DeviceId=test&np_env=np");
});

test("rewritten RNPS bundle URLs can use the local cache", async t => {
  const { origin, dataDir } = await startTestServer(t);
  const directory = path.join(dataDir, "bundles", "13.60.00.07");
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, "millennium-falcon.epkg"), "cached-account-app");
  const nativeFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("upstream fetch should not run"); };
  t.after(() => { globalThis.fetch = nativeFetch; });

  const response = await nativeFetch(origin +
    "/rnps/millenniumfalcon/bundles/13.60.00.07/millennium-falcon.epkg?DeviceId=test");
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "cached-account-app");
});

test("account setup logs retain status without authentication or telemetry payloads", async t => {
  const { origin, logDir } = await startTestServer(t);
  for (const route of ["/np/csla/v10/console/consoleToken", "/api/oauth/token",
    "/b/ss/sample", "/api/telemetry/v1/publish/telemetry/telemetry", "/bclog/v1/events"]) {
    const response = await fetch(origin + route + "?device=private-query", {
      method: "POST", body: Buffer.from("\x00private-body"),
    });
    assert.equal(response.status, route === "/api/oauth/token" ? 401 : 200, route);
    await response.arrayBuffer();
    const log = readFileSync(path.join(logDir, "np_requests.jsonl"), "utf8");
    assert.doesNotMatch(log, /private-query|private-body/);
    const rows = log.trim().split("\n").map(line => JSON.parse(line));
    const request = rows.find(row => row.path === route);
    assert.ok(request);
    assert.ok(rows.some(row => row.np === request.np && row.resp === response.status));
  }
});

test("consoleToken sends JSON without a charset parameter", async t => {
  const { origin } = await startTestServer(t);
  const response = await fetch(origin + "/api/csla/v10/console/consoleToken", { method: "POST" });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "application/json");
  const body = await response.json();
  assert.match(body.consoleToken, /^[0-9a-f]{32}$/);
  assert.equal(body.token, body.consoleToken);

  const other = await fetch(origin + "/api/subscriptions/v2/users/me/services/pssubscriptions");
  assert.equal(other.headers.get("content-type"), "application/json; charset=utf-8");
});
