// Loopback only. Synthetic accounts and PCM isolate relay cost from TLS and storage.
import http from 'node:http';
import { once } from 'node:events';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { setTimeout as wait } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { createVoiceRelay } from '../voice-relay.mjs';

const size = Number(process.argv[2] || 4);
const count = Number(process.argv[3] || 32);
if (![size,count].every(Number.isInteger) || size < 2 || size > 16 ||
    count < 1 || size * count > 512) throw Error('Expected 2–16 peers per room, up to 512 clients.');
const server = http.createServer();
const relay = createVoiceRelay({server,
  authenticate: id => ({accountId:id, onlineId:id, expiresAt:Date.now()+60000}),
  hasPartyMember: (room,id) => room === id.split('.')[0]
});
server.listen(0,'127.0.0.1');
await once(server,'listening');
const peers = [];
const lag = monitorEventLoopDelay({resolution: 5});
let received = 0, unexpected = 0, sent = 0;
try {
  for (let n=0; n<count; n++) {
    const sessionId = String(n).padStart(36,'0');
    const ids = new Set();
    await Promise.all(Array.from({length:size}, async (_,i) => {
      const token = sessionId + '.' + i;
      const ws = new WebSocket('ws://127.0.0.1:' + server.address().port + '/freedom/voice');
      peers.push(ws);
      const ready = new Promise((resolve,reject) => {
        ws.on('error',reject);
        ws.on('message',(data,binary) => {
          if (binary) {
            const sender = data.toString('hex',8,24);
            if (!ids.has(sender) || sender === ws.peerId || data.length !== 664) unexpected++;
            else received++;
            return;
          }
          const event = JSON.parse(data);
          if (event.type === 'ready') ws.send(JSON.stringify({type:'joinParty',sessionId}));
          if (event.type !== 'party' || event.members.length !== size) return;
          ws.peerId = event.members.find(m => m.accountId === token).peerId;
          ids.add(ws.peerId);
          ws.frame = Buffer.alloc(664);
          ws.frame.write('FV01');
          ws.frame[4]=1;
          ws.frame[7]=24;
          Buffer.from(ws.peerId,'hex').copy(ws.frame,8);
          resolve();
        });
      });
      await once(ws,'open',{signal:AbortSignal.timeout(3000)});
      ws.send(JSON.stringify({type:'auth',token}));
      const deadline = wait(5000, null, {ref:false}).then(() => {throw Error('Join timeout');});
      await Promise.race([ready, deadline]);
    }));
  }
  lag.enable();
  const start = performance.now();
  for (let tick=0; tick<250; tick++) {
    await wait(Math.max(0, start+tick*20-performance.now()));
    for (const ws of peers) { ws.send(ws.frame); sent++; }
  }
  const duration = performance.now()-start;
  const expected = sent*(size-1);
  for (let i=0; i<100 && received<expected; i++) await wait(20);
  console.log({size,count,clients:peers.length,sent,received,expected,unexpected,
    sendMs:Math.round(duration),loopP99Ms:lag.percentile(99)/1e6});
  if (received !== expected || unexpected || duration > 5500) process.exitCode=1;
} finally {
  lag.disable();
  for (const ws of peers) ws.terminate();
  relay.close();
  server.close();
}
