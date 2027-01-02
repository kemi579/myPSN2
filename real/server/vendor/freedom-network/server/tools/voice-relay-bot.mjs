#!/usr/bin/env node
// TEST-ONLY diagnostic bot. Use a dedicated account; never a player account.
import { readFile } from 'node:fs/promises';
import { WebSocket } from 'ws';

const USAGE = `Test-only Freedom voice relay bot.
Usage: node tools/voice-relay-bot.mjs --origin https://HOST --code ROOM --token-file PATH
  [--seconds 10] [--hz 440] [--echo | --echo-only]

Joins /freedom/voice, sends a mono 16 kHz signed-16 PCM tone, and leaves.
--echo also returns received PCM to the room (loud feedback is possible).
HTTP is accepted only for 127.0.0.1 or [::1] local tests. Tokens are never printed.`;

function argumentsFrom(argv) {
  if (argv.length === 1 && ['--help', '-h'].includes(argv[0])) return null;
  const values = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (key === '--echo' || key === '--echo-only') {
      values.echo = true;
      values.echoOnly = key === '--echo-only';
      continue;
    }
    if (!['--origin', '--code', '--token-file', '--seconds', '--hz'].includes(key)
      || values[key] !== undefined || ++i >= argv.length) throw new Error('Invalid arguments; use --help.');
    values[key] = argv[i];
  }
  for (const key of ['--origin', '--code', '--token-file']) {
    if (!values[key]) throw new Error(`Missing ${key}; use --help.`);
  }
  const origin = new URL(values['--origin']);
  const local = origin.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(origin.hostname);
  if ((!local && origin.protocol !== 'https:') || origin.pathname !== '/' || origin.search
    || origin.hash || origin.username || origin.password) throw new Error('Origin must be HTTPS without a path (HTTP only on loopback).');
  if (!/^[A-Fa-f0-9]{12}$/.test(values['--code'])) throw new Error('Room code must be 12 hexadecimal characters.');
  const seconds = Number(values['--seconds'] || 10);
  const hz = Number(values['--hz'] || 440);
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 300) throw new Error('Seconds must be >0 and <=300.');
  if (!Number.isFinite(hz) || hz < 20 || hz > 4000) throw new Error('Frequency must be 20..4000 Hz.');
  return { origin, code: values['--code'].toUpperCase(), tokenFile: values['--token-file'], seconds, hz, echo: !!values.echo, echoOnly: !!values.echoOnly };
}

function makeTone(peerId, hz) {
  const frame = Buffer.alloc(24 + 640);
  frame.write('FV01', 0, 'ascii');
  frame[4] = 1;
  frame.writeUInt16BE(24, 6);
  Buffer.from(peerId, 'hex').copy(frame, 8);
  let phase = 0;
  const step = Math.floor(hz * 2 ** 32 / 16000) >>> 0;
  for (let i = 0; i < 320; i++) {
    const position = (phase >>> 16) & 0xffff;
    const wave = position < 32768 ? -32768 + position * 2
      : 32767 - (position - 32768) * 2;
    frame.writeInt16LE(Math.trunc(wave * 12000 / 32768), 24 + i * 2);
    phase = (phase + step) >>> 0;
  }
  return frame;
}

const args = argumentsFrom(process.argv.slice(2));
if (!args) process.stdout.write(USAGE + '\n');
else {
  const token = (await readFile(args.tokenFile, 'utf8')).trim();
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new Error('Invalid Freedom session token.');
  const url = args.origin.origin.replace(/^http/, 'ws') + '/freedom/voice';
  const ws = new WebSocket(url, { perMessageDeflate: false });
  let peerId;
  let interval;
  let joined = false;
  let phase = 0;
  let deadline;
  const finish = code => {
    clearInterval(interval);
    clearTimeout(deadline);
    if (ws.readyState === WebSocket.OPEN) ws.close(code);
  };
  ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', token })));
  ws.on('message', (raw, binary) => {
    if (binary) {
      process.stdout.write(JSON.stringify({ event: 'audio', bytes: raw.length }) + '\n');
      if (args.echo && peerId && raw.length === 664 && ws.readyState === WebSocket.OPEN) {
        const reply = Buffer.from(raw);
        Buffer.from(peerId, 'hex').copy(reply, 8);
        ws.send(reply);
      }
      return;
    }
    const message = JSON.parse(raw);
    if (message.type === 'ready') {
      ws.send(JSON.stringify({ type: 'join', code: args.code }));
      return;
    }
    if (message.type === 'party') {
      if (!joined) {
        joined = true;
        // Our joining member is appended last in the first party membership event.
        peerId = message.members.at(-1).peerId;
        if (!peerId) return finish(1008);
        process.stdout.write(JSON.stringify({ event: 'joined', code: message.code, echo: args.echo }) + '\n');
        if (!args.echoOnly) {
          const tone = makeTone(peerId, args.hz);
          interval = setInterval(() => {
            if (ws.readyState !== WebSocket.OPEN) return finish(1000);
            // Advance the phase buffer so consecutive 20 ms frames remain a continuous tone.
            const step = Math.floor(args.hz * 2 ** 32 / 16000) >>> 0;
            for (let i = 0; i < 320; i++) {
              const position = (phase >>> 16) & 0xffff;
              const wave = position < 32768 ? -32768 + position * 2
                : 32767 - (position - 32768) * 2;
              tone.writeInt16LE(Math.trunc(wave * 12000 / 32768), 24 + i * 2);
              phase = (phase + step) >>> 0;
            }
            ws.send(tone);
          }, 20);
        }
        deadline = setTimeout(() => finish(1000), args.seconds * 1000);
      }
      return;
    }
    if (message.type === 'error') {
      process.stderr.write(JSON.stringify(message) + '\n');
      finish(1000);
    }
  });
  ws.on('close', code => {
    clearInterval(interval);
    clearTimeout(deadline);
    process.stdout.write(JSON.stringify({ event: 'closed', code }) + '\n');
  });
  ws.on('error', error => process.stderr.write(JSON.stringify({ event: 'error', message: error.message }) + '\n'));
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => finish(1000));
}
