#!/usr/bin/env node
// Round-trip a disposable fixture through the public bound-console save route.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const [origin, tokenFile] = process.argv.slice(2);
if (!origin?.startsWith('https://') || !tokenFile) {
  console.error('Usage: node live-native-save-smoke.mjs HTTPS_ORIGIN TOKEN_FILE');
  process.exit(2);
}
const token = readFileSync(tokenFile, 'utf8').trim();
if (!/^[A-Za-z0-9_-]{15}$/.test(token)) throw new Error('Expected a bound NP token.');
const route = origin + '/np/freedom/saves/TESTFIXTURE/voice-save-smoke.bin';
const list = origin + '/np/freedom/saves';
const bytes = Buffer.from('Freedom native save route smoke fixture\n', 'utf8');
const digest = createHash('sha256').update(bytes).digest('hex');
const headers = { Authorization: `Bearer ${token}` };
let created = false;
try {
  const put = await fetch(route, { method: 'PUT', headers: {
    ...headers, 'Content-Type': 'application/octet-stream', 'If-None-Match': '*',
  }, body: bytes, signal: AbortSignal.timeout(10000) });
  if (put.status !== 201) throw new Error(`PUT returned ${put.status}`);
  created = true;
  const saved = (await put.json()).save;
  if (saved.sha256 !== digest || saved.size !== bytes.length) throw new Error('Save metadata mismatch.');
  const get = await fetch(route, { headers, signal: AbortSignal.timeout(10000) });
  if (get.status !== 200 || !Buffer.from(await get.arrayBuffer()).equals(bytes))
    throw new Error('Downloaded bytes differ.');
  const listed = await fetch(list, { headers, signal: AbortSignal.timeout(10000) });
  if (listed.status !== 200 || (await listed.json()).saves?.length !== 1)
    throw new Error('Save list did not contain exactly the fixture.');
  console.log(JSON.stringify({ uploaded: true, verified: true, bytes: bytes.length }));
} finally {
  if (created) {
    const removed = await fetch(route, { method: 'DELETE', headers,
      signal: AbortSignal.timeout(10000) });
    if (removed.status !== 200) throw new Error(`Fixture cleanup returned ${removed.status}`);
  }
}
