#!/usr/bin/env node
// TEST-ONLY duplex bridge: Party native PCM <-> authenticated Freedom WSS PCM.
// The console connects only to the LAN listen address and receives no token.
import net from 'node:net';
import { readFile } from 'node:fs/promises';
import { WebSocket } from 'ws';

const usage = 'Usage: node tools/voice-lan-playback-bridge.mjs --origin https://HOST --token-file PATH [--listen 192.0.2.101] [--port 19210] [--seconds 120]';
const values = {};
for (let i = 2; i < process.argv.length; ++i) {
  const key = process.argv[i];
  if (!['--origin', '--token-file', '--listen', '--port', '--seconds'].includes(key)
    || values[key] || ++i >= process.argv.length) throw new Error(usage);
  values[key] = process.argv[i];
}
if (!values['--origin'] || !values['--token-file']) throw new Error(usage);
const origin = new URL(values['--origin']);
const local = origin.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(origin.hostname);
if ((!local && origin.protocol !== 'https:') || origin.pathname !== '/' || origin.search || origin.hash
  || origin.username || origin.password) throw new Error('HTTPS origin required (HTTP only on loopback).');
const listen = values['--listen'] || '192.0.2.101';
if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(listen)) throw new Error('Listen must be an IPv4 literal.');
const port = Number(values['--port'] || 19210);
const seconds = Number(values['--seconds'] || 120);
if (!Number.isInteger(port) || port < 1024 || port > 65535
  || !Number.isFinite(seconds) || seconds < 10 || seconds > 300) throw new Error('Invalid port/duration.');
const token = (await readFile(values['--token-file'], 'utf8')).trim();
if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new Error('Invalid Freedom session token.');

let client;
let server;
let peerReady = false;
let peerId;
let upload = Buffer.alloc(0);
let uploadFrames = 0;
let downloadFrames = 0;
const ws = new WebSocket(origin.origin.replace(/^https/, 'wss') + '/freedom/voice', {
  perMessageDeflate: false,
});
const report = (event, extra = {}) => process.stdout.write(JSON.stringify({ event, ...extra }) + '\n');
function finish(code = 1000) {
  clearTimeout(deadline);
  if (server) server.close();
  if (client) client.destroy();
  if (ws.readyState === WebSocket.OPEN) ws.close(code);
  else ws.terminate();
}
const deadline = setTimeout(() => finish(1000), seconds * 1000);

ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', token })));
ws.on('message', (raw, binary) => {
  if (binary) {
    if (raw.length === 664 && client && !client.destroyed) {
      const pcm = raw.subarray(24);
      const native = Buffer.alloc(3840);
      for (let i = 0; i < 320; ++i) {
        const sample = pcm.readInt16LE(i * 2);
        for (let copy = 0; copy < 3; ++copy) {
          const offset = i * 12 + copy * 4;
          native.writeInt16LE(sample, offset);
          native.writeInt16LE(sample, offset + 2);
        }
      }
      ++downloadFrames;
      if (client.write(native)) return;
      client.once('drain', () => report('tcp_drain'));
    }
    return;
  }
  let message;
  try { message = JSON.parse(raw.toString('utf8')); }
  catch { return finish(1007); }
  if (message.type === 'ready') {
    ws.send(JSON.stringify({ type: 'create' }));
    return;
  }
  if (message.type === 'error') {
    report('relay_error', { message: message.message });
    return finish(1008);
  }
  if (message.type !== 'party' || peerReady) return;
  peerReady = true;
  peerId = message.members.at(-1).peerId;
  if (!peerId) return finish(1008);
  server = net.createServer(socket => {
    if (client) { socket.destroy(); return; }
    client = socket;
    socket.setNoDelay(true);
    socket.on('data', chunk => {
      upload = Buffer.concat([upload, chunk]);
      while (upload.length >= 640 && ws.readyState === WebSocket.OPEN) {
        const frame = Buffer.alloc(664);
        frame.write('FV01', 0, 'ascii');
        frame[4] = 1;
        frame.writeUInt16BE(24, 6);
        Buffer.from(peerId, 'hex').copy(frame, 8);
        upload.subarray(0, 640).copy(frame, 24);
        ws.send(frame);
        ++uploadFrames;
        upload = upload.subarray(640);
      }
    });
    socket.on('error', error => report('tcp_error', { message: error.message }));
    socket.on('close', () => { client = undefined; report('tcp_closed'); });
    report('tcp_connected', { remote: socket.remoteAddress });
  });
  server.maxConnections = 1;
  server.on('error', error => { report('listen_error', { message: error.message }); finish(1008); });
  server.listen(port, listen, () => report('listening', { listen, port, code: message.code }));
});
ws.on('close', code => { clearTimeout(deadline); if (server) server.close(); if (client) client.destroy(); report('closed', { code, uploadFrames, downloadFrames }); });
ws.on('error', error => report('relay_socket_error', { message: error.message }));
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => finish(1000));
