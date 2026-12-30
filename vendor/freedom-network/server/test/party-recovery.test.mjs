import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import path from "node:path";
import { test } from "node:test";
import { WebSocket } from "ws";
import { createFreedom } from "../server.mjs";
import { startTestServer } from "./helpers.mjs";

test('party persistence discards sequence counters from deleted contexts', async t => {
  const { db, dataDir } = await startTestServer(t);
  const accountId = '1000000000000000001';
  db.prepare('INSERT INTO users(accountId,onlineId,lastOnlineDate) VALUES (?,?,?)')
    .run(accountId, 'SequenceOwner', new Date().toISOString());
  const token = 'sequenceCleanupToken';
  const hash = createHash('sha256').update(token).digest('hex');
  writeFileSync(path.join(dataDir, 'np_token_bindings.json'),
    JSON.stringify({ tokens: { [hash]: accountId } }));
  const file = path.join(dataDir, 'party_state.json');
  const state = { sessions: [], invitations: [], rtcBridgePeers: [],
    pushSequences: { abandonedContext: 9000 }, voiceManaged: [] };
  writeFileSync(file, JSON.stringify(state));
  const restarted = createFreedom({ dataDir, logDir: path.join(dataDir, 'sequence-logs') });
  try {
    restarted.server.listen(0, '127.0.0.1');
    await once(restarted.server, 'listening');
    const base = `http://127.0.0.1:${restarted.server.address().port}`;
    const response = await fetch(base + '/np/sessionManager/v2/partySessions', {
      method: 'POST', headers: {
        Authorization: `Bearer ${token}`, 'Content-Type': 'application/json',
      }, body: JSON.stringify({ v2PartySessions: [{ members: [{ accountId: 'me' }] }] }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).pushSequences, {});
  } finally { await restarted.close(); }
});

test("creating a new party replaces a persisted solo party but preserves a room with guests", async t => {
  const { origin, db, dataDir } = await startTestServer(t);
  const owner = "1000000000000000001";
  const guest = "1000000000000000002";
  const ownerToken = "partyRecoveryOwnerToken";
  const guestToken = "partyRecoveryGuestToken";
  for (const [id, name] of [[owner, "Owner"], [guest, "Guest"]]) {
    db.prepare("INSERT INTO users(accountId,onlineId,lastOnlineDate) VALUES (?,?,?)")
      .run(id, name, new Date().toISOString());
  }
  const digest = token => createHash("sha256").update(token).digest("hex");
  writeFileSync(path.join(dataDir, "np_token_bindings.json"), JSON.stringify({ tokens: {
    [digest(ownerToken)]: owner, [digest(guestToken)]: guest,
  } }));
  const send = (base, token, route, method = "GET", body) => fetch(base + route, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const create = async (base, token) => {
    const response = await send(base, token, "/np/sessionManager/v2/partySessions", "POST", {
      v2PartySessions: [{ visibilityType: "PUBLIC", joinableUserType: "ANYONE", sessionType: "ROOM", members: [{ accountId: "me", platform: "PS5" }] }],
    });
    assert.equal(response.status, 200);
    return (await response.json()).v2PartySessions[0];
  };

  const stale = await create(origin, ownerToken);
  const restarted = createFreedom({ dataDir, logDir: path.join(dataDir, "restart-logs"), inviteCode: "" });
  try {
    restarted.server.listen(0, "127.0.0.1");
    await once(restarted.server, "listening");
    const freshOrigin = `http://127.0.0.1:${restarted.server.address().port}`;

    const current = await create(freshOrigin, ownerToken);
    const afterCreate = await send(freshOrigin, ownerToken, "/np/sessionManager/v2/partySessions");
    assert.equal(afterCreate.status, 200);
    assert.deepEqual((await afterCreate.json()).v2PartySessions.map(s => s.sessionId), [current.sessionId]);
    const removed = await send(freshOrigin, ownerToken,
      `/np/sessionManager/v2/partySessions/${stale.sessionId}`);
    assert.equal(removed.status, 404);
    await removed.arrayBuffer();

    const rejoined = await send(freshOrigin, ownerToken,
      `/np/sessionManager/v2/partySessions/${current.sessionId}/members`, "POST", {
        members: [{ accountId: "me", platform: "me", pushContexts: [{ contextId: "fresh-console-context" }] }],
      });
    assert.equal(rejoined.status, 200);
    const refreshed = (await rejoined.json()).v2PartySessions[0];
    assert.equal(refreshed.members.length, 1);
    assert.equal(refreshed.members[0].pushContexts[0].contextId, "fresh-console-context");

    const joined = await send(freshOrigin, guestToken,
      `/np/sessionManager/v2/partySessions/${current.sessionId}/members`, "POST", {
        members: [{ accountId: "me", platform: "PS5" }],
      });
    assert.equal(joined.status, 200);
    await joined.arrayBuffer();
    const next = await create(freshOrigin, ownerToken);
    const afterGuest = await send(freshOrigin, ownerToken, "/np/sessionManager/v2/partySessions");
    assert.equal(afterGuest.status, 200);
    const sessions = (await afterGuest.json()).v2PartySessions;
    assert.deepEqual(sessions.map(s => s.sessionId), [current.sessionId, next.sessionId]);
    assert.deepEqual(sessions[0].members.map(m => m.accountId), [owner, guest]);
  } finally {
    await restarted.close();
  }
});

test('a damaged party snapshot is preserved while unrelated services stay available', async t => {
  const { dataDir } = await startTestServer(t);
  const file = path.join(dataDir, 'party_state.json');
  writeFileSync(file, '{"sessions":[');
  const restarted = createFreedom({dataDir, logDir:path.join(dataDir,'recovery-logs')});
  try {
    restarted.server.listen(0,'127.0.0.1');
    await once(restarted.server,'listening');
    const origin = 'http://127.0.0.1:' + restarted.server.address().port;
    assert.equal((await fetch(origin + '/freedom/health')).status, 200);
    const id = '1000000000000000001';
    restarted.db.prepare('INSERT INTO users(accountId,onlineId,lastOnlineDate) VALUES (?,?,?)')
      .run(id,'RecoveryOwner',new Date().toISOString());
    const hash = createHash('sha256').update('recoveryTest').digest('hex');
    writeFileSync(path.join(dataDir,'np_token_bindings.json'), JSON.stringify({tokens:{[hash]:id}}));
    const response = await fetch(origin + '/np/sessionManager/v2/partySessions', {
      method:'POST', headers:{Authorization:'Bearer recoveryTest','Content-Type':'application/json'},
      body:JSON.stringify({v2PartySessions:[{members:[{accountId:'me'}]}]})
    });
    assert.equal(response.status,503);
    assert.equal(readFileSync(file,'utf8'),'{"sessions":[');
  } finally { await restarted.close(); }
});

test('persisted inactive solo parties are pruned when party discovery resumes', async t => {
  const { dataDir, db } = await startTestServer(t);
  const accountId = '1000000000000000001';
  db.prepare('INSERT INTO users(accountId,onlineId,lastOnlineDate) VALUES (?,?,?)')
    .run(accountId, 'SoloOwner', new Date().toISOString());
  const token = 'soloPruneToken';
  const hash = createHash('sha256').update(token).digest('hex');
  writeFileSync(path.join(dataDir, 'np_token_bindings.json'), JSON.stringify({ tokens: { [hash]: accountId } }));
  const old = new Date(Date.now() - 13 * 60 * 60 * 1000).toISOString();
  const fresh = new Date().toISOString();
  const sessions = [
    { sessionId: '00000000-0000-4000-8000-00000000001a', createdDatetime: fresh,
      updatedDatetime: fresh, members: [] },
    { sessionId: '00000000-0000-4000-8000-00000000001b', createdDatetime: old,
      updatedDatetime: old, members: [{ accountId }] },
    { sessionId: '00000000-0000-4000-8000-00000000001c', createdDatetime: fresh,
      updatedDatetime: fresh, members: [{ accountId }] },
  ];
  const file = path.join(dataDir, 'party_state.json');
  writeFileSync(file, JSON.stringify({ sessions, invitations: [], rtcBridgePeers: [] }));
  const restarted = createFreedom({ dataDir, logDir: path.join(dataDir, 'prune-logs') });
  try {
    restarted.server.listen(0, '127.0.0.1');
    await once(restarted.server, 'listening');
    const origin = `http://127.0.0.1:${restarted.server.address().port}`;
    const response = await fetch(origin + '/np/sessionManager/v2/partySessions', {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(response.status, 200);
    const visible = (await response.json()).v2PartySessions;
    assert.deepEqual(visible.map(s => s.sessionId), [sessions[2].sessionId]);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).sessions.map(s => s.sessionId),
      [sessions[2].sessionId]);
  } finally { await restarted.close(); }
});

test('voice-managed party expires after server restart if its member does not reconnect', async t => {
  const { dataDir, db } = await startTestServer(t);
  const accountId = '1000000000000000001';
  const sessionId = '00000000-0000-4000-8000-00000000000a';
  const token = 'restartVoiceToken';
  db.prepare('INSERT INTO users(accountId,onlineId,lastOnlineDate) VALUES (?,?,?)')
    .run(accountId, 'RestartVoice', new Date().toISOString());
  const hash = createHash('sha256').update(token).digest('hex');
  writeFileSync(path.join(dataDir, 'np_token_bindings.json'), JSON.stringify({ tokens: { [hash]: accountId } }));
  const file = path.join(dataDir, 'party_state.json');
  writeFileSync(file, JSON.stringify({ sessions: [{ sessionId, members: [{ accountId }] }],
    voiceManaged: [`${sessionId}:${accountId}`] }));
  const restarted = createFreedom({ dataDir, logDir: path.join(dataDir, 'voice-restart-logs'),
    voiceDisconnectGraceMs: 40 });
  try {
    restarted.server.listen(0, '127.0.0.1');
    await once(restarted.server, 'listening');
    const origin = `http://127.0.0.1:${restarted.server.address().port}`;
    await delay(90);
    const response = await fetch(origin + '/np/sessionManager/v2/partySessions', {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).v2PartySessions, []);
    const snapshot = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual(snapshot.sessions, []);
    assert.deepEqual(snapshot.voiceManaged, []);
  } finally { await restarted.close(); }
});

test('new party without a voice socket loses its ghost member after grace', async t => {
  const { origin, dataDir, db } = await startTestServer(t, { voiceDisconnectGraceMs: 40 });
  const accountId = '1000000000000000001';
  const token = 'neverConnectedVoice';
  db.prepare('INSERT INTO users(accountId,onlineId,lastOnlineDate) VALUES (?,?,?)')
    .run(accountId, 'NeverConnected', new Date().toISOString());
  const hash = createHash('sha256').update(token).digest('hex');
  writeFileSync(path.join(dataDir, 'np_token_bindings.json'), JSON.stringify({ tokens: { [hash]: accountId } }));
  const root = '/np/sessionManager/v2/partySessions';
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const created = await fetch(origin + root, { method: 'POST', headers,
    body: JSON.stringify({ v2PartySessions: [{ members: [{ accountId: 'me' }] }] }) });
  assert.equal(created.status, 200);
  const sessionId = (await created.json()).v2PartySessions[0].sessionId;
  assert.deepEqual(JSON.parse(readFileSync(path.join(dataDir, 'party_state.json'), 'utf8')).voiceManaged,
    [`${sessionId}:${accountId}`]);
  await delay(90);
  const listed = await fetch(origin + root, { headers });
  assert.deepEqual((await listed.json()).v2PartySessions, []);
  const snapshot = JSON.parse(readFileSync(path.join(dataDir, 'party_state.json'), 'utf8'));
  assert.deepEqual(snapshot.sessions, []);
  assert.deepEqual(snapshot.voiceManaged, []);
});

test('explicit leave deletes the final member and party immediately', async t => {
  const { origin, dataDir, db } = await startTestServer(t, { voiceDisconnectGraceMs: 60_000 });
  const accountId = '1000000000000000001';
  const token = 'explicitLeaveToken';
  db.prepare('INSERT INTO users(accountId,onlineId,lastOnlineDate) VALUES (?,?,?)')
    .run(accountId, 'ExplicitLeave', new Date().toISOString());
  const hash = createHash('sha256').update(token).digest('hex');
  writeFileSync(path.join(dataDir, 'np_token_bindings.json'), JSON.stringify({ tokens: { [hash]: accountId } }));
  const root = '/np/sessionManager/v2/partySessions';
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const created = await fetch(origin + root, { method: 'POST', headers,
    body: JSON.stringify({ v2PartySessions: [{ members: [{ accountId: 'me' }] }] }) });
  assert.equal(created.status, 200);
  const sessionId = (await created.json()).v2PartySessions[0].sessionId;
  const left = await fetch(`${origin}${root}/${sessionId}/members/me`, { method: 'DELETE', headers });
  assert.equal(left.status, 200);
  assert.deepEqual((await (await fetch(origin + root, { headers })).json()).v2PartySessions, []);
  const snapshot = JSON.parse(readFileSync(path.join(dataDir, 'party_state.json'), 'utf8'));
  assert.deepEqual(snapshot.sessions, []);
  assert.deepEqual(snapshot.voiceManaged, []);
});

test('explicit leave closes a live voice socket and deletes its empty party', async t => {
  const { origin, dataDir, db } = await startTestServer(t, { voiceDisconnectGraceMs: 60_000 });
  const accountId = '1000000000000000001';
  const token = 'voiceLeaveTokn1';
  db.prepare('INSERT INTO users(accountId,onlineId,lastOnlineDate) VALUES (?,?,?)')
    .run(accountId, 'VoiceLeave', new Date().toISOString());
  const hash = createHash('sha256').update(token).digest('hex');
  writeFileSync(path.join(dataDir, 'np_token_bindings.json'), JSON.stringify({ tokens: { [hash]: accountId } }));
  const root = '/np/sessionManager/v2/partySessions';
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const created = await fetch(origin + root, { method: 'POST', headers,
    body: JSON.stringify({ v2PartySessions: [{ members: [{ accountId: 'me' }] }] }) });
  assert.equal(created.status, 200);
  const sessionId = (await created.json()).v2PartySessions[0].sessionId;
  const ws = new WebSocket(origin.replace(/^http/, 'ws') + '/freedom/voice/party', { origin });
  try {
    await once(ws, 'open');
    ws.send(JSON.stringify({ type: 'auth', token }));
    assert.equal(JSON.parse((await once(ws, 'message'))[0].toString()).type, 'ready');
    ws.send(JSON.stringify({ type: 'joinParty', sessionId }));
    assert.equal(JSON.parse((await once(ws, 'message'))[0].toString()).type, 'party');
    const closed = once(ws, 'close');
    const left = await fetch(`${origin}${root}/${sessionId}/members/me`, { method: 'DELETE', headers });
    assert.equal(left.status, 200);
    assert.equal((await closed)[0], 4003);
    assert.deepEqual((await (await fetch(origin + root, { headers })).json()).v2PartySessions, []);
    const snapshot = JSON.parse(readFileSync(path.join(dataDir, 'party_state.json'), 'utf8'));
    assert.deepEqual(snapshot.sessions, []);
    assert.deepEqual(snapshot.voiceManaged, []);
  } finally {
    ws.terminate();
  }
});

test('restored party without prior voice history also expires after grace', async t => {
  const { dataDir, db } = await startTestServer(t);
  const accountId = '1000000000000000001';
  const sessionId = '00000000-0000-4000-8000-00000000001d';
  const token = 'legacyGhostVoice';
  db.prepare('INSERT INTO users(accountId,onlineId,lastOnlineDate) VALUES (?,?,?)')
    .run(accountId, 'LegacyGhost', new Date().toISOString());
  const hash = createHash('sha256').update(token).digest('hex');
  writeFileSync(path.join(dataDir, 'np_token_bindings.json'), JSON.stringify({ tokens: { [hash]: accountId } }));
  const file = path.join(dataDir, 'party_state.json');
  writeFileSync(file, JSON.stringify({ sessions: [{ sessionId, members: [{ accountId }] }] }));
  const restarted = createFreedom({ dataDir, logDir: path.join(dataDir, 'legacy-ghost-logs'),
    voiceDisconnectGraceMs: 40 });
  try {
    restarted.server.listen(0, '127.0.0.1');
    await once(restarted.server, 'listening');
    await delay(90);
    const origin = `http://127.0.0.1:${restarted.server.address().port}`;
    const response = await fetch(origin + '/np/sessionManager/v2/partySessions', {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.deepEqual((await response.json()).v2PartySessions, []);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).sessions, []);
  } finally { await restarted.close(); }
});

test('a native voice reconnect keeps a restored party beyond its grace window', async t => {
  const { dataDir, db } = await startTestServer(t);
  const accountId = '1000000000000000001';
  const sessionId = '00000000-0000-4000-8000-00000000001e';
  const token = 'reconnectVoice1';
  db.prepare('INSERT INTO users(accountId,onlineId,lastOnlineDate) VALUES (?,?,?)')
    .run(accountId, 'ReconnectingVoice', new Date().toISOString());
  const hash = createHash('sha256').update(token).digest('hex');
  writeFileSync(path.join(dataDir, 'np_token_bindings.json'), JSON.stringify({ tokens: { [hash]: accountId } }));
  const file = path.join(dataDir, 'party_state.json');
  writeFileSync(file, JSON.stringify({ sessions: [{ sessionId, members: [{ accountId }] }],
    voiceManaged: [`${sessionId}:${accountId}`] }));
  const restarted = createFreedom({ dataDir, logDir: path.join(dataDir, 'voice-reconnect-logs'),
    voiceDisconnectGraceMs: 250 });
  let ws;
  try {
    restarted.server.listen(0, '127.0.0.1');
    await once(restarted.server, 'listening');
    const origin = `http://127.0.0.1:${restarted.server.address().port}`;
    ws = new WebSocket(origin.replace(/^http/, 'ws') + '/freedom/voice/party', { origin });
    await once(ws, 'open');
    ws.send(JSON.stringify({ type: 'auth', token }));
    assert.equal(JSON.parse((await once(ws, 'message'))[0].toString()).type, 'ready');
    ws.send(JSON.stringify({ type: 'joinParty', sessionId }));
    assert.equal(JSON.parse((await once(ws, 'message'))[0].toString()).type, 'party');
    await delay(320);
    const response = await fetch(origin + '/np/sessionManager/v2/partySessions', {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).v2PartySessions.map(s => s.sessionId), [sessionId]);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).voiceManaged, [`${sessionId}:${accountId}`]);
  } finally {
    ws?.terminate();
    await restarted.close();
  }
});
