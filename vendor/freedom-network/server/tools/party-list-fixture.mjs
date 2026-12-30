#!/usr/bin/env node
// Generate one real NP party-list response for the native C parser check.
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createFreedom } from '../server.mjs';

const dir = await mkdtemp(path.join(tmpdir(), 'freedom-party-fixture-'));
const app = createFreedom({ dataDir: path.join(dir, 'data'), logDir: path.join(dir, 'logs') });
try {
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const origin = `http://127.0.0.1:${app.server.address().port}`;
  const registration = await fetch(origin + '/freedom/api/console/register', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ onlineId: 'PartyFixture', password: 'fixture-only-password' }),
  });
  if (registration.status !== 201) throw new Error('Could not register fixture account.');
  const { npToken } = await registration.json();
  const headers = { Authorization: `Bearer ${npToken}`, 'Content-Type': 'application/json' };
  const created = await fetch(origin + '/np/sessionManager/v2/partySessions', {
    method: 'POST', headers,
    body: JSON.stringify({ v2PartySessions: [{ members: [{ accountId: 'me' }] }] }),
  });
  if (created.status !== 200) throw new Error('Could not create fixture party.');
  await created.arrayBuffer();
  const listed = await fetch(origin + '/np/sessionManager/v2/users/me/partySessions', { headers });
  if (listed.status !== 200) throw new Error('Could not list fixture party.');
  process.stdout.write(await listed.text());
} finally {
  await app.close();
  await rm(dir, { recursive: true, force: true });
}
