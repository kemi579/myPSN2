#!/usr/bin/env node
/* Public HTTPS streaming smoke test using an operator-only temporary binding.
 * Uses generated zero bytes; never reads or modifies an actual console save. */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Readable } from 'node:stream';

const [origin = 'https://server.example.invalid', dataDir = '/opt/freedom/data'] = process.argv.slice(2);
const token = readFileSync(`${dataDir}/native_party_probe.cfg`, 'utf8').split(' ', 1)[0];
if (!/^[A-Za-z0-9_-]{15}$/.test(token)) throw new Error('Invalid temporary NP token.');
const size = 96 * 1024 * 1024;
const chunk = Buffer.alloc(1024 * 1024);
const path = '/np/freedom/saves/PPSATEST/Synthetic-96MiB.bin';
const url = origin + path;
const headers = { Authorization: `Bearer ${token}` };
const expected = createHash('sha256');
for (let i = 0; i < size / chunk.length; i++) expected.update(chunk);
const expectedDigest = expected.digest('hex');
const source = Readable.from((async function* () {
  for (let i = 0; i < size / chunk.length; i++) yield chunk;
})());
let uploaded = false;
try {
  const put = await fetch(url, {
    method: 'PUT', headers: { ...headers, 'Content-Type': 'application/octet-stream',
      'Content-Length': String(size), 'If-None-Match': '*' },
    body: source, duplex: 'half', signal: AbortSignal.timeout(240000),
  });
  const putBody = await put.json();
  if (put.status !== 201 || putBody.save?.size !== size ||
      putBody.save?.sha256 !== expectedDigest) throw new Error(`PUT status ${put.status}`);
  uploaded = true;
  const get = await fetch(url, { headers, signal: AbortSignal.timeout(240000) });
  if (get.status !== 200 || Number(get.headers.get('content-length')) !== size)
    throw new Error(`GET status ${get.status}`);
  const actual = createHash('sha256');
  let bytes = 0;
  for await (const part of get.body) { actual.update(part); bytes += part.length; }
  if (bytes !== size || actual.digest('hex') !== expectedDigest)
    throw new Error('Downloaded bytes or digest mismatch.');
  console.log(JSON.stringify({ upload: put.status, download: get.status,
    bytes, digestMatch: true }));
} finally {
  if (uploaded) {
    const deleted = await fetch(url, { method: 'DELETE', headers,
      signal: AbortSignal.timeout(10000) });
    if (deleted.status !== 200) throw new Error(`Cleanup DELETE status ${deleted.status}`);
  }
}
