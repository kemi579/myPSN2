#!/usr/bin/env node
// Operator smoke test. Reads a dedicated bound token from a 0600 file and
// prints only the created session ID and non-secret status.
import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import { WebSocket } from 'ws';

const [origin, tokenFile] = process.argv.slice(2);
if (!origin || !tokenFile || !origin.startsWith('https://')) {
  console.error('Usage: node live-native-voice-smoke.mjs HTTPS_ORIGIN TOKEN_FILE');
  process.exit(2);
}
const token = readFileSync(tokenFile, 'utf8').trim();
if (!/^[A-Za-z0-9_-]{15}$/.test(token)) throw new Error('Expected a bound NP token.');
const root = '/np/sessionManager/v2/partySessions';
async function api(path, method = 'GET', body) {
  const response = await fetch(origin + path, { method,
    headers: { Authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10000) });
  if (response.status !== 200) throw new Error(`${method} ${path} returned ${response.status}`);
  return response.json();
}
const created = await api(root, 'POST', { v2PartySessions: [{
  visibilityType: 'PRIVATE', joinableUserType: 'NO_ONE', sessionType: 'ROOM',
  members: [{ accountId: 'me', platform: 'PS5' }],
}] });
const sessionId = created.v2PartySessions?.[0]?.sessionId;
if (!/^[0-9a-f-]{36}$/.test(sessionId || '')) throw new Error('No party session ID.');
let joined = false;
let ws;
try {
  ws = new WebSocket(origin.replace(/^https:/, 'wss:') + '/freedom/voice/party');
  await once(ws, 'open', { signal: AbortSignal.timeout(10000) });
  ws.send(JSON.stringify({ type: 'auth', token }));
  const ready = JSON.parse((await once(ws, 'message', { signal: AbortSignal.timeout(10000) }))[0]);
  if (ready.type !== 'ready') throw new Error('Native WSS auth failed.');
  ws.send(JSON.stringify({ type: 'joinParty', sessionId }));
  const roster = JSON.parse((await once(ws, 'message', { signal: AbortSignal.timeout(10000) }))[0]);
  if (roster.type !== 'party' || roster.sessionId !== sessionId || roster.members?.length !== 1)
    throw new Error('Native WSS party join failed.');
  joined = true;
  ws.close(1000, 'smoke test');
  await once(ws, 'close', { signal: AbortSignal.timeout(10000) });
  const afterClose = await api(root);
  console.log(JSON.stringify({ sessionId, joined, afterCloseCount: afterClose.v2PartySessions?.length }));
} finally {
  ws?.terminate();
  if (!joined) {
    try { await api(`${root}/${sessionId}/members/me`, 'DELETE'); } catch {}
  }
}
