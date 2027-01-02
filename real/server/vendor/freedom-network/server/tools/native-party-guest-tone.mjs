#!/usr/bin/env node
/* Temporary fixture peer: sends a quiet tone and counts PS5 FV01 frames.
 * Reads the token from the protected fixture file; never prints audio/token. */
import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import { WebSocket } from 'ws';

const [origin = 'https://server.example.invalid', dataDir = '/opt/freedom/data'] = process.argv.slice(2);
const token = readFileSync(`${dataDir}/native_party_guest.token`, 'utf8').trim();
const meta = JSON.parse(readFileSync(`${dataDir}/native_party_probe.meta`, 'utf8'));
if (!/^[A-Za-z0-9_-]{15}$/.test(token) || !/^[0-9a-f-]{36}$/.test(meta.session || ''))
  throw new Error('Invalid guest fixture.');

const ws = new WebSocket(origin.replace(/^https:/, 'wss:') + '/freedom/voice/party');
await once(ws, 'open', { signal: AbortSignal.timeout(10000) });
ws.send(JSON.stringify({ type: 'auth', token }));
let ownId = null, received = 0, sent = 0, complete = false;
const deadline = setTimeout(() => ws.terminate(), 90000).unref();
ws.on('message', (raw, binary) => {
  if (binary) {
    if (raw.length === 664 && raw.toString('ascii', 0, 4) === 'FV01' &&
        raw.toString('hex', 8, 24) !== ownId) received++;
    return;
  }
  const message = JSON.parse(raw);
  if (message.type === 'ready') {
    ws.send(JSON.stringify({ type: 'joinParty', sessionId: meta.session }));
  } else if (message.type === 'party' && message.members?.length === 2 && !ownId) {
    ownId = message.selfPeerId;
    if (!/^[a-f0-9]{32}$/.test(ownId)) return ws.terminate();
    clearTimeout(deadline);
    let sample = 0;
    const ticker = setInterval(() => {
      if (ws.readyState !== WebSocket.OPEN || sent >= 400) {
        clearInterval(ticker);
        complete = sent >= 400;
        ws.close(1000, 'fixture complete');
        return;
      }
      const packet = Buffer.alloc(664);
      packet.write('FV01', 0, 'ascii');
      packet[4] = 1;
      packet.writeUInt16BE(24, 6);
      Buffer.from(ownId, 'hex').copy(packet, 8);
      for (let i = 0; i < 320; i++, sample++)
        packet.writeInt16LE(Math.round(3000 * Math.sin(2 * Math.PI * 440 * sample / 16000)), 24 + i * 2);
      ws.send(packet);
      sent++;
    }, 20);
  }
});
await once(ws, 'close', { signal: AbortSignal.timeout(120000) });
console.log(JSON.stringify({ sent, received, complete }));
if (!complete || received === 0) process.exitCode = 1;
