import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import { startTestServer } from './helpers.mjs';

async function register(base, onlineId) {
  const result = await fetch(base + '/register', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ onlineId, password: 'freedom-test-password' }),
  });
  assert.ok(result.ok);
  return (await result.json()).token;
}

async function connect(t, origin, token, route = '/freedom/voice') {
  const ws = new WebSocket(origin.replace(/^http/, 'ws') + route, { origin });
  t.after(() => ws.terminate());
  const json = [];
  const binary = [];
  ws.on('message', (raw, isBinary) => {
    if (isBinary) binary.push(Buffer.from(raw));
    else json.push(JSON.parse(raw));
  });
  await once(ws, 'open');
  const send = message => ws.send(JSON.stringify(message));
  async function next(type) {
    const signal = AbortSignal.timeout(3000);
    while (!json.some(event => event.type === type)) await once(ws, 'message', { signal });
    return json.splice(json.findIndex(event => event.type === type), 1)[0];
  }
  async function audio() {
    const signal = AbortSignal.timeout(3000);
    while (!binary.length) await once(ws, 'message', { signal });
    return binary.shift();
  }
  if (token) {
    send({ type: 'auth', token });
    await next('ready');
  }
  return { ws, send, next, audio, binary, json };
}

function frame(peerId, fill = 7) {
  const result = Buffer.alloc(24 + 640, fill);
  result.write('FV01', 0, 'ascii');
  result[4] = 1;
  result[5] = 0;
  result.writeUInt16BE(24, 6);
  Buffer.from(peerId, 'hex').copy(result, 8);
  return result;
}

test('native voice create/join relays both ways, excludes sender, and honors mute', async t => {
  const { origin, base } = await startTestServer(t);
  const host = await connect(t, origin, await register(base, 'VoiceHost'));
  const guest = await connect(t, origin, await register(base, 'VoiceGuest'));
  host.send({ type: 'create' });
  const created = await host.next('party');
  assert.match(created.code, /^[A-F0-9]{12}$/);
  assert.equal(created.members.length, 1);
  const hostId = created.members[0].peerId;
  assert.match(hostId, /^[a-f0-9]{32}$/);
  assert.equal(created.selfPeerId, hostId);
  assert.equal(created.members[0].onlineId, 'VoiceHost');

  guest.send({ type: 'join', code: created.code.toLowerCase() });
  const joined = await guest.next('party');
  assert.equal(joined.members.length, 2);
  const hostRoster = await host.next('party');
  assert.equal(hostRoster.members.length, 2);
  assert.equal(hostRoster.selfPeerId, hostId);
  const guestId = joined.members.find(member => member.onlineId === 'VoiceGuest').peerId;
  assert.equal(joined.selfPeerId, guestId);

  const hostPcm = frame(hostId, 11);
  host.ws.send(hostPcm);
  const atGuest = await guest.audio();
  assert.deepEqual(atGuest, hostPcm);
  assert.equal(atGuest.toString('hex', 8, 24), hostId);
  await delay(100);
  assert.equal(host.binary.length, 0, 'relay must not echo to the sender');

  const guestPcm = frame(guestId, 22);
  guest.ws.send(guestPcm);
  assert.deepEqual(await host.audio(), guestPcm);
  await delay(100);
  assert.equal(guest.binary.length, 0);

  guest.send({ type: 'mute', muted: true });
  assert.equal((await guest.next('party')).members.find(m => m.peerId === guestId).muted, true);
  assert.equal((await host.next('party')).members.find(m => m.peerId === guestId).muted, true);
  guest.ws.send(frame(guestId));
  await delay(150);
  assert.equal(host.binary.length, 0, 'muted members must not transmit');
  guest.send({ type: 'mute', muted: false });
  await guest.next('party');
  await host.next('party');

  guest.send({ type: 'leave' });
  await guest.next('left');
  assert.equal((await host.next('party')).members.length, 1);
  guest.send({ type: 'join', code: created.code });
  const rejoined = await guest.next('party');
  assert.notEqual(rejoined.members.find(m => m.onlineId === 'VoiceGuest').peerId, guestId);
  await host.next('party');
  const closed = once(guest.ws, 'close');
  guest.ws.terminate();
  await closed;
  assert.equal((await host.next('party')).members.length, 1);
});

test('native voice rejects unauthenticated and malformed input', async t => {
  const { origin, base } = await startTestServer(t);
  for (const event of [{ type: 'create' }, { type: 'auth', token: 'invalid' }]) {
    const peer = await connect(t, origin);
    peer.send(event);
    assert.equal((await once(peer.ws, 'close'))[0], 4001);
  }
  const peer = await connect(t, origin, await register(base, 'BadVoiceFrame'));
  peer.send({ type: 'create' });
  await peer.next('party');
  peer.ws.send(Buffer.alloc(664));
  assert.equal((await once(peer.ws, 'close'))[0], 1007);

  const oversized = await connect(t, origin, await register(base, 'LargeVoiceFrame'));
  oversized.ws.send(Buffer.alloc(24 + 1025));
  assert.equal((await once(oversized.ws, 'close'))[0], 1009);
});

test('voice rooms hold six authenticated accounts and logout cleans membership', async t => {
  const { origin, base } = await startTestServer(t);
  const peers = [];
  for (let i = 0; i < 6; i++) peers.push(await connect(t, origin, await register(base, `VoiceLimit${i}`)));
  peers[0].send({ type: 'create' });
  const { code } = await peers[0].next('party');
  for (let i = 1; i < peers.length; i++) {
    peers[i].send({ type: 'join', code });
    await peers[i].next('party');
  }
  const seventh = await connect(t, origin, await register(base, 'VoiceLimit6'));
  seventh.send({ type: 'join', code });
  assert.equal((await seventh.next('error')).request, 'join');

  const token = await register(base, 'LogoutVoice');
  const logoutPeer = await connect(t, origin, token);
  logoutPeer.send({ type: 'create' });
  await logoutPeer.next('party');
  const logoutClosed = once(logoutPeer.ws, 'close');
  const result = await fetch(base + '/logout', { method: 'POST', headers: { Authorization: 'Bearer ' + token } });
  assert.ok(result.ok);
  assert.equal((await logoutClosed)[0], 4001);
});

test('party voice follows membership, invitations, capacity, kick and leave', {timeout: 12000}, async t => {
  const { origin, base, db } = await startTestServer(t);
  async function player(name) {
    const token = await register(base, name);
    const post = async (route, data) => {
      const r = await fetch(base + route, {method:'POST', headers:{
        Authorization: 'Bearer ' + token, 'Content-Type':'application/json'
      }, body:JSON.stringify(data)});
      assert.equal(r.status, 200);
      return r.json();
    };
    const {code, deviceToken} = await post('/device/start-code', {});
    await post('/device/approve', {code});
    const linked = await post('/device/poll', {deviceToken});
    const voice = await connect(t, origin, linked.token);
    const api = (route, method = 'GET', body) => fetch(origin + route, {
      method, headers:{ Authorization: 'Bearer ' + linked.npToken, 'Content-Type':'application/json' },
      body:JSON.stringify(body)
    });
    return {voice, api, id:linked.user.accountId, session:linked.token, otherSession:token};
  }
  const host = await player('PartyOwner');
  const guest = await player('PartyGuest');
  const friend = await player('PartyFriend');
  db.prepare('INSERT INTO relationships VALUES (?,?,1)').run(friend.id, host.id);
  const root = '/np/sessionManager/v2/partySessions';
  const member = {members:[{accountId:'me', platform:'PS5'}]};
  const create = await host.api(root, 'POST', {v2PartySessions:[{...member, maxMembers:2}]});
  const {sessionId} = (await create.json()).v2PartySessions[0];
  const party = root + '/' + sessionId;
  const join = {type:'joinParty', sessionId};
  for (const route of [root, '/v1/sessions/partySessions', '/np/sessionManager/v2/friends/partySessions']) {
    assert.equal((await (await guest.api(route)).json()).totalItemCount, 0);
    assert.equal((await (await friend.api(route)).json()).totalItemCount, 1);
  }
  assert.equal((await guest.api(party)).status, 404);
  assert.equal((await guest.api(party+'/members/me','POST',member)).status, 403);
  host.voice.send(join);
  const room = await host.voice.next('party');
  assert.equal(room.sessionId, sessionId);
  assert.equal(room.code, undefined);
  assert.equal((await host.api(party+'/invitations','POST',{invitations:[{to:{accountId:guest.id}}]})).status, 200);
  guest.voice.send(join);
  assert.equal((await guest.voice.next('error')).request, 'joinParty');
  assert.equal((await guest.api(party+'/members/me','POST',member)).status, 200);
  assert.equal((await friend.api(party+'/members/me','POST',member)).status, 409);
  guest.voice.send(join);
  await guest.voice.next('party');
  assert.equal((await host.voice.next('party')).members.length, 2);
  const pcm = frame(room.members[0].peerId);
  host.voice.ws.send(pcm);
  assert.deepEqual(await guest.voice.audio(), pcm);
  guest.voice.send({type:'mute', muted:true});
  const previousPeerId = (await guest.voice.next('party')).members.find(m => m.accountId === guest.id).peerId;
  await host.voice.next('party');
  const secondDevice = await connect(t, origin, guest.otherSession);
  secondDevice.send({...join, previousPeerId});
  assert.equal((await secondDevice.next('error')).request, 'joinParty');
  const replacedSocket = once(guest.voice.ws, 'close');
  guest.voice = await connect(t, origin, guest.session);
  guest.voice.send({...join, previousPeerId});
  assert.equal((await replacedSocket)[0], 4004);
  const resumed = (await guest.voice.next('party')).members.find(m => m.accountId === guest.id);
  assert.notEqual(resumed.peerId, previousPeerId);
  assert.equal(resumed.muted, true);
  assert.equal((await host.voice.next('party')).members.length, 2);
  guest.voice.ws.send(frame(resumed.peerId));
  guest.voice.send({type:'mute', muted:false});
  await host.voice.next('party');
  assert.equal(host.voice.binary.length, 0);
  guest.voice.ws.send(frame(resumed.peerId));
  assert.deepEqual(await host.voice.audio(), frame(resumed.peerId));
  const kicked = once(guest.voice.ws,'close');
  assert.equal((await host.api(party+'/members/'+guest.id,'DELETE')).status, 200);
  assert.equal((await kicked)[0], 4003);
  assert.equal((await host.voice.next('party')).members.length, 1);
  assert.equal((await guest.api(party+'/members/me','POST',member)).status, 403);
  assert.equal((await friend.api(party+'/members/me','POST',member)).status, 200);
  friend.voice.send(join);
  await friend.voice.next('party');
  await host.voice.next('party');
  const other = await guest.api(root,'POST',{v2PartySessions:[member]});
  const otherId = (await other.json()).v2PartySessions[0].sessionId;
  host.voice.send({type:'joinParty',sessionId:otherId});
  await host.voice.next('error');
  host.voice.send(join);
  assert.equal((await host.voice.next('party')).members.find(m => m.accountId === host.id).peerId,room.members[0].peerId);
  // A new party created while the original has guests keeps both memberships.
  const fresh = await host.api(root,'POST',{v2PartySessions:[member]});
  const nextId = (await fresh.json()).v2PartySessions[0].sessionId;
  host.voice.send({type:'joinParty',sessionId:nextId});
  const moved = await host.voice.next('party');
  assert.equal(moved.sessionId,nextId);
  assert.notEqual(moved.members[0].peerId,room.members[0].peerId);
  assert.equal((await friend.voice.next('party')).members.length,1);
  host.voice.ws.send(frame(moved.members[0].peerId));
  host.voice.send(join);
  assert.equal((await host.voice.next('party')).sessionId,sessionId);
  assert.equal((await friend.voice.next('party')).members.length,2);
  assert.equal(friend.voice.binary.length,0);
  const left = once(friend.voice.ws,'close');
  assert.equal((await friend.api(party+'/members/me','DELETE')).status, 200);
  assert.equal((await left)[0], 4003);
  const replaced = once(host.voice.ws,'close');
  assert.equal((await host.api(root,'POST',{v2PartySessions:[member]})).status, 200);
  assert.equal((await replaced)[0], 4003);
});

test('an abandoned native voice party is removed after reconnect grace', async t => {
  const { origin, base, dataDir } = await startTestServer(t, { voiceDisconnectGraceMs: 40 });
  const token = await register(base, 'DepartingOwner');
  const post = async (route, body) => {
    const response = await fetch(base + route, { method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body) });
    assert.equal(response.status, 200);
    return response.json();
  };
  const { code, deviceToken } = await post('/device/start-code', {});
  await post('/device/approve', { code });
  const linked = await post('/device/poll', { deviceToken });
  const wrongCredential = new WebSocket(origin.replace(/^http/, 'ws') + '/freedom/voice/party', { origin });
  t.after(() => wrongCredential.terminate());
  await once(wrongCredential, 'open');
  wrongCredential.send(JSON.stringify({ type: 'auth', token: linked.token }));
  assert.equal((await once(wrongCredential, 'close'))[0], 4001);
  const np = (route) => fetch(origin + route, {
    headers: { Authorization: `Bearer ${linked.npToken}` },
  });
  const created = await fetch(origin + '/np/sessionManager/v2/partySessions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${linked.npToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ v2PartySessions: [{ members: [{ accountId: 'me' }] }] }),
  });
  assert.equal(created.status, 200);
  const sessionId = (await created.json()).v2PartySessions[0].sessionId;
  const voice = await connect(t, origin, linked.npToken, '/freedom/voice/party');
  voice.send({ type: 'joinParty', sessionId });
  await voice.next('party');
  assert.deepEqual(JSON.parse(readFileSync(path.join(dataDir, 'party_state.json'), 'utf8')).voiceManaged,
    [`${sessionId}:${linked.user.accountId}`]);
  const closed = once(voice.ws, 'close');
  voice.ws.terminate();
  await closed;
  await delay(90);
  assert.deepEqual((await (await np('/np/sessionManager/v2/partySessions')).json()).v2PartySessions, []);
});
