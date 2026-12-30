// Run only after native-party-fixture.mjs setup; prints no credential material.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const dataDir = process.env.FREEDOM_DATA_DIR || '/opt/freedom/data';
const token = readFileSync(`${dataDir}/native_party_probe.cfg`, 'utf8').split(' ', 1)[0];
assert.match(token, /^[A-Za-z0-9_-]{15}$/);
const route = 'http://127.0.0.1:9443/np/subscriptions/v2/users/me/premium?feature=cloudsavedata';
const denied = await fetch(route);
assert.equal(denied.status, 401);
const allowed = await fetch(route, { headers: { Authorization: `Bearer ${token}` } });
assert.equal(allowed.status, 200);
assert.deepEqual(await allowed.json(), { authorization: true });
console.log('bound cloud-save authorization: HTTP 200, authorization true; unbound: HTTP 401');
