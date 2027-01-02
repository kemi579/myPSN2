#!/usr/bin/env node
/* Operator-only temporary native WSS fixture. Never prints the NP token. */
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const [action, dataDir = '/opt/freedom/data'] = process.argv.slice(2);
if (!['setup', 'setup-dual', 'cleanup'].includes(action)) throw new Error('Expected setup, setup-dual or cleanup.');
const bindingsPath = path.join(dataDir, 'np_token_bindings.json');
const metaPath = path.join(dataDir, 'native_party_probe.meta');
const fixturePath = path.join(dataDir, 'native_party_probe.cfg');
const presencePath = path.join(dataDir, 'native_party_presence.cfg');
const guestPath = path.join(dataDir, 'native_party_guest.token');
const db = new DatabaseSync(path.join(dataDir, 'freedom.sqlite'));
const digest = token => createHash('sha256').update(token).digest('hex');
const bindings = JSON.parse(readFileSync(bindingsPath, 'utf8'));
if (!bindings.tokens || typeof bindings.tokens !== 'object') throw new Error('Invalid bindings.');
function saveBindings() {
  const temporary = `${bindingsPath}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(bindings), { mode: 0o600 });
  renameSync(temporary, bindingsPath);
}
if (action === 'setup' || action === 'setup-dual') {
  if (db.prepare("SELECT 1 FROM users WHERE onlineId='FProbeVoice'").get())
    throw new Error('Fixture account already exists; cleanup first.');
  let accountId;
  do { accountId = `199${randomBytes(8).readBigUInt64BE().toString().padStart(16, '0').slice(0, 16)}`; }
  while (db.prepare('SELECT 1 FROM users WHERE accountId=?').get(accountId));
  const token = randomBytes(12).toString('base64url').slice(0, 15);
  db.prepare('INSERT INTO users(accountId,onlineId,platform,lastOnlineDate) VALUES(?,?,?,?)')
    .run(accountId, 'FProbeVoice', 'PS5', new Date().toISOString());
  bindings.tokens[digest(token)] = accountId;
  saveBindings();
  writeFileSync(metaPath, JSON.stringify({ accountId, tokenHash: digest(token) }), { mode: 0o600 });
  const response = await fetch('http://127.0.0.1:9443/np/sessionManager/v2/partySessions', {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ v2PartySessions: [{ visibilityType: 'PRIVATE',
      joinableUserType: 'NO_ONE', sessionType: 'ROOM', members: [{ accountId: 'me', platform: 'PS5' }] }] }),
    signal: AbortSignal.timeout(10000),
  });
  if (response.status !== 200) throw new Error(`Party create returned ${response.status}; run cleanup.`);
  const session = (await response.json()).v2PartySessions?.[0]?.sessionId;
  if (!/^[0-9a-f-]{36}$/.test(session || '')) throw new Error('Invalid session; run cleanup.');
  writeFileSync(fixturePath, `${token} ${session}\n`, { mode: 0o600 });
  writeFileSync(presencePath, `${accountId} FProbeVoice ${token}\n`, { mode: 0o600 });
  writeFileSync(metaPath, JSON.stringify({ accountId, tokenHash: digest(token), session }), { mode: 0o600 });
  if (action === 'setup-dual') {
    let guestId;
    do { guestId = `198${randomBytes(8).readBigUInt64BE().toString().padStart(16, '0').slice(0, 16)}`; }
    while (db.prepare('SELECT 1 FROM users WHERE accountId=?').get(guestId));
    const guestToken = randomBytes(12).toString('base64url').slice(0, 15);
    db.prepare('INSERT INTO users(accountId,onlineId,platform,lastOnlineDate) VALUES(?,?,?,?)')
      .run(guestId, 'FProbeGuest', 'PS5', new Date().toISOString());
    bindings.tokens[digest(guestToken)] = guestId;
    saveBindings();
    writeFileSync(guestPath, guestToken + '\n', { mode: 0o600 });
    writeFileSync(metaPath, JSON.stringify({ accountId, tokenHash: digest(token), session,
      guestId, guestHash: digest(guestToken) }), { mode: 0o600 });
    const invite = await fetch(`http://127.0.0.1:9443/np/sessionManager/v2/partySessions/${session}/invitations`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ invitations: [{ to: { accountId: guestId } }] }),
      signal: AbortSignal.timeout(10000),
    });
    if (invite.status !== 200) throw new Error(`Guest invitation returned ${invite.status}; run cleanup.`);
    const joined = await fetch(`http://127.0.0.1:9443/np/sessionManager/v2/partySessions/${session}/members/me`, {
      method: 'POST', headers: { Authorization: `Bearer ${guestToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ members: [{ accountId: 'me', platform: 'PS5' }] }),
      signal: AbortSignal.timeout(10000),
    });
    if (joined.status !== 200) throw new Error(`Guest join returned ${joined.status}; run cleanup.`);
  }
  console.log(JSON.stringify({ fixture: fixturePath, session, accountId }));
} else {
  const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
  if (!/^199\d{16}$/.test(meta.accountId) || !/^[a-f0-9]{64}$/.test(meta.tokenHash) ||
      bindings.tokens[meta.tokenHash] !== meta.accountId)
    throw new Error('Fixture identity mismatch; refusing cleanup.');
  if (meta.guestId && (!/^198\d{16}$/.test(meta.guestId) ||
      !/^[a-f0-9]{64}$/.test(meta.guestHash) ||
      bindings.tokens[meta.guestHash] !== meta.guestId))
    throw new Error('Guest fixture identity mismatch; refusing cleanup.');
  if (meta.session) {
    const body = JSON.parse(readFileSync(path.join(dataDir, 'party_state.json'), 'utf8'));
    const party = body.sessions.find(s => s.sessionId === meta.session);
    const allowed = new Set([meta.accountId, meta.guestId].filter(Boolean));
    if (party && party.members.some(m => !allowed.has(String(m.accountId))))
      throw new Error('Unexpected party guest; refusing cleanup.');
    if (party) {
      if (meta.guestId && party.members.some(m => String(m.accountId) === meta.guestId)) {
        const guestToken = readFileSync(guestPath, 'utf8').trim();
        if (digest(guestToken) !== meta.guestHash) throw new Error('Guest token mismatch.');
        const left = await fetch(`http://127.0.0.1:9443/np/sessionManager/v2/partySessions/${meta.session}/members/me`, {
          method: 'DELETE', headers: { Authorization: `Bearer ${guestToken}` },
          signal: AbortSignal.timeout(10000),
        });
        if (left.status !== 200) throw new Error(`Guest cleanup returned ${left.status}.`);
      }
      const token = readFileSync(fixturePath, 'utf8').split(' ', 1)[0];
      if (digest(token) !== meta.tokenHash) throw new Error('Fixture token mismatch.');
      const response = await fetch(`http://127.0.0.1:9443/np/sessionManager/v2/partySessions/${meta.session}/members/me`, {
        method: 'DELETE', headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(10000),
      });
      if (response.status !== 200) throw new Error(`Party cleanup returned ${response.status}.`);
    }
  }
  delete bindings.tokens[meta.tokenHash];
  if (meta.guestHash) delete bindings.tokens[meta.guestHash];
  saveBindings();
  if (meta.guestId) db.prepare('DELETE FROM users WHERE accountId=? AND onlineId=?')
    .run(meta.guestId, 'FProbeGuest');
  db.prepare('DELETE FROM users WHERE accountId=? AND onlineId=?')
    .run(meta.accountId, 'FProbeVoice');
  rmSync(fixturePath, { force: true });
  rmSync(presencePath, { force: true });
  rmSync(guestPath, { force: true });
  rmSync(metaPath, { force: true });
  console.log('Fixture token and account removed.');
}
db.close();
