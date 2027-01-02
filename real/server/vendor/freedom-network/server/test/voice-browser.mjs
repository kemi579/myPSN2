// Opt-in test: node server/test/voice-browser.mjs. Set FREEDOM_TURN_URLS and
// FREEDOM_TURN_SECRET to require a relay on both ends of the test call.
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createRealtime } from '../realtime.mjs';

const browser = process.env.FREEDOM_BROWSER || [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome', '/usr/bin/chromium'
].find(existsSync);
if (!browser) throw new Error('Set FREEDOM_BROWSER to a Chrome or Edge executable.');
const relay = Boolean(process.env.FREEDOM_TURN_URLS);
const key = randomUUID();
const voice = readFileSync(new URL('../../pc-companion/voice.js', import.meta.url));

async function check(connectVoice, tokens, relay) {
  const errors = [], connections = [], state = [];
  const waitFor = async (label, predicate) => {
    const until = Date.now() + 15000;
    while (!await predicate()) {
      if (errors.length) throw new Error(errors.join(', '));
      if (Date.now() > until) throw new Error('Timed out waiting for ' + label);
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  };
  window.RTCPeerConnection = class extends RTCPeerConnection {
    constructor(options) {
      super({ ...options, iceTransportPolicy: relay ? 'relay' : 'all' });
      connections.push(this);
    }
  };
  const [a, b] = tokens.map((token, i) => connectVoice({
    token, onState: snapshot => { state[i] = snapshot; },
    onError: error => errors.push(error), onEvent: () => {}
  }));
  try {
    await waitFor('authentication', () => state[0]?.connected && state[1]?.connected);
    await a.create();
    await waitFor('party creation', () => state[0].roomCode);
    await b.join(state[0].roomCode);
    await waitFor('voice connection', () => connections.length === 2
      && state.every(s => s.members.length === 2 && s.members.every(m => m.connected)));
    await waitFor('audio in both directions', async () => {
      const reports = await Promise.all(connections.map(pc => pc.getStats()));
      return reports.every(report => [...report.values()].some(
        s => s.type === 'inbound-rtp' && s.kind === 'audio' && s.packetsReceived > 5));
    });
    a.toggleMute();
    await waitFor('mute', () => state[1].members.some(m => !m.me && m.muted)
      && connections.some(pc => !pc.getSenders()[0].track.enabled));
    const tracks = connections.map(pc => pc.getSenders()[0].track);
    a.leave();
    await waitFor('peer departure', () => state[1].members.length === 1);
    b.leave();
    if (tracks.some(track => track.readyState !== 'ended')) throw new Error('Microphone still in use');
    if (errors.length) throw new Error(errors.join(', '));
  } finally {
    a.close();
    b.close();
  }
}

const tokens = [randomUUID(), randomUUID()];
const result = Promise.withResolvers();
const server = createServer((req, res) => {
  if (req.url === '/' + key) {
    res.setHeader('Content-Type', 'text/html');
    res.end(`<!doctype html><script type="module">
      import { connectVoice } from '/voice.js';
      (${check})(connectVoice, ${JSON.stringify(tokens)}, ${relay})
        .then(() => 'OK', error => error.message)
        .then(body => fetch('/result/${key}', { method: 'POST', body }));
    </script>`);
  } else if (req.url === '/voice.js') {
    res.setHeader('Content-Type', 'text/javascript');
    res.end(voice);
  } else if (req.method === 'POST' && req.url === '/result/' + key) {
    let message = '';
    req.on('data', chunk => { message += chunk; });
    req.on('end', () => {
      res.end();
      if (message === 'OK') result.resolve();
      else result.reject(new Error(message));
    });
  } else res.writeHead(404).end();
});
const realtime = createRealtime({
  server, connected() {}, disconnected() {},
  authenticate(token) {
    const i = tokens.indexOf(token);
    return i < 0 ? null : { accountId: String(i + 1), onlineId: 'test' + i, expiresAt: Date.now() + 90_000 };
  }
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const tempRoot = tmpdir();
const profile = mkdtempSync(join(tempRoot, 'freedom-voice-'));
const env = { ...process.env };
delete env.FREEDOM_TURN_SECRET;
const child = spawn(browser, [
  '--headless', '--no-first-run', '--disable-background-networking', '--disable-extensions',
  '--user-data-dir=' + profile, '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
  'http://127.0.0.1:' + server.address().port + '/' + key
], { env, stdio: 'ignore', windowsHide: true });
child.on('error', result.reject);
child.on('exit', () => result.reject(new Error('Browser exited before finishing the call')));
const timeout = setTimeout(() => result.reject(new Error('Browser test timeout')), 60_000);
try {
  await result.promise;
  console.log('PASS: bidirectional WebRTC audio, mute and teardown (' + (relay ? 'TURN only' : 'direct') + ')');
} finally {
  clearTimeout(timeout);
  realtime.close();
  server.close();
  if (child.exitCode === null && child.pid) {
    const exited = once(child, 'exit');
    child.kill();
    await exited;
  }
  if (dirname(profile) === tempRoot) rmSync(profile, { recursive: true, force: true, maxRetries: 8 });
}
