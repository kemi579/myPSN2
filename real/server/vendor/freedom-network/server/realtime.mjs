import { createHmac, randomBytes } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import path2 from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';

const ROOM_LIMIT = 6;
const AUTH_TIMEOUT = 8_000;
const PING_INTERVAL = 25_000;

function iceConfig() {
  const urls = value => (value || '').split(',').map(s => s.trim()).filter(Boolean);
  const stun = urls(process.env.FREEDOM_STUN_URLS);
  const turn = urls(process.env.FREEDOM_TURN_URLS);
  const secret = process.env.FREEDOM_TURN_SECRET;
  if (turn.length && !secret) throw new Error('FREEDOM_TURN_URLS requires FREEDOM_TURN_SECRET');
  if (stun.some(s => !/^stuns?:[^/\s]+$/.test(s)) || turn.some(s => !/^turns?:[^/\s]+$/.test(s))) {
    throw new Error('Invalid STUN or TURN URL');
  }
  return accountId => {
    const servers = stun.length ? [{ urls: stun }] : [];
    if (turn.length) {
      const username = `${Math.floor(Date.now() / 1000) + 3600}:${accountId}`;
      const credential = createHmac('sha1', secret).update(username).digest('base64');
      servers.push({ urls: turn, username, credential });
    }
    return servers;
  };
}

// Only forward fields understood by RTCPeerConnection. The sender identity
// always comes from the authenticated socket.
function signalBody({ description, candidate }) {
  if (description && !candidate && ['offer', 'answer'].includes(description.type)
    && typeof description.sdp === 'string' && description.sdp.length > 0) {
    return { description: { type: description.type, sdp: description.sdp } };
  }
  if (candidate && !description) {
    const { candidate: text, sdpMid, sdpMLineIndex, usernameFragment } = candidate;
    if (typeof text === 'string' && text.length <= 4096
      && (typeof sdpMid === 'string' || Number.isInteger(sdpMLineIndex))
      && (sdpMid == null || typeof sdpMid === 'string')
      && (sdpMLineIndex == null || Number.isInteger(sdpMLineIndex))
      && (usernameFragment == null || typeof usernameFragment === 'string')) {
      return { candidate: { candidate: text, sdpMid, sdpMLineIndex, usernameFragment } };
    }
  }
}

export function createRealtime({ server, authenticate, connected, disconnected, push2Upgrade, npWsDiagnostic = false, logDir }) {
  const iceServers = iceConfig();
  const wss = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024, perMessageDeflate: false });
  const users = new Map(); // Multiple companion tabs may subscribe to one account.
  const rooms = new Map();

  function upgrade(req, socket, head) {
    // The native PCM relay owns this independent endpoint.
    if (req.url === '/freedom/voice' || req.url === '/freedom/voice/party') return;
    if (req.url?.split('?', 1)[0] === '/np/pushNotification' && push2Upgrade) {
      push2Upgrade(req, socket, head);
      return;
    }
    const origin = req.headers.origin;
    const sameHost = !origin || ['http://', 'https://'].some(s => origin === s + req.headers.host);
    // The ScePartyDaemon dump has no /np/ws literal and no PS5 frames have
    // reached it. Keep capture explicitly opt-in; it is not voice signaling.
    if (req.url === '/np/ws') {
      if (!npWsDiagnostic) {
        socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        return;
      }
      if (npWss.clients.size >= 4) {
        socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
        return;
      }
      npWss.handleUpgrade(req, socket, head, ws => npWss.emit('connection', ws));
      return;
    }
    if (req.url !== '/freedom/events' || !sameHost || wss.clients.size >= 1024) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws));
  }
  server.on('upgrade', upgrade);

  // --- /np/ws: bounded, metadata-only diagnostic capture ---
  const npWss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024, perMessageDeflate: false });
  const npLogDir = logDir || process.env.FREEDOM_LOG_DIR || '/opt/freedom/logs';
  function npFrameLog(entry) {
    try {
      appendFileSync(path2.join(npLogDir, 'np_ws_frames.jsonl'),
        JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n', { mode: 0o600 });
    } catch {}
  }
  npWss.on('connection', ws => {
    npFrameLog({ kind: 'open' });
    let allowance = 20;
    let last = Date.now();
    let idle = setTimeout(() => ws.close(1000, 'Diagnostic idle'), 60_000).unref();
    ws.on('message', (data, isBinary) => {
      const current = Date.now();
      allowance = Math.min(20, allowance + (current - last) / 200) - 1;
      last = current;
      if (allowance < 0) return ws.close(1008, 'Diagnostic rate limit');
      clearTimeout(idle);
      idle = setTimeout(() => ws.close(1000, 'Diagnostic idle'), 60_000).unref();
      npFrameLog({ kind: 'frame', length: data.length, binary: isBinary });
    });
    ws.on('close', code => { clearTimeout(idle); npFrameLog({ kind: 'close', code }); });
    ws.on('error', () => {});
  });

  function send(ws, message) {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (ws.user?.expiresAt <= Date.now()) return ws.close(4001, 'Session expired');
    if (ws.bufferedAmount > 512 * 1024) return ws.terminate();
    ws.send(JSON.stringify(message));
  }

  function broadcast(room, refreshIce = false) {
    const members = Array.from(room.peers.values(), ({ peerId, user, muted }) => ({
      peerId, accountId: user.accountId, onlineId: user.onlineId, muted
    }));
    for (const ws of room.peers.values()) {
      send(ws, {
        type: 'party', code: room.code, members,
        iceServers: refreshIce ? iceServers(ws.user.accountId) : undefined
      });
    }
  }

  function leave(ws) {
    const { room } = ws;
    if (!room) return;
    ws.room = null;
    room.peers.delete(ws.peerId);
    if (!room.peers.size) rooms.delete(room.code);
    else broadcast(room);
  }

  function detach(ws) {
    clearTimeout(ws.deadline);
    leave(ws);
    if (!ws.user) return;
    const { accountId } = ws.user;
    ws.user = null;
    const sockets = users.get(accountId);
    sockets.delete(ws);
    if (!sockets.size) {
      users.delete(accountId);
      disconnected(accountId);
    }
  }

  function scheduleExpiry(ws) {
    const delay = ws.user.expiresAt - Date.now();
    if (delay <= 0) return ws.close(4001, 'Session expired');
    ws.deadline = setTimeout(() => scheduleExpiry(ws), Math.min(delay, 2_147_483_647)).unref();
  }

  function authorize(ws, message) {
    const token = message.token;
    const user = message.type === 'auth' && typeof token === 'string' && token.length <= 1024
      && authenticate(token);
    if (!user || user.expiresAt <= Date.now()) return ws.close(4001, 'Sign in required');
    const sockets = users.get(user.accountId) || new Set();
    if (sockets.size >= 8) return ws.close(4008, 'Too many sessions');
    ws.user = user;
    users.set(user.accountId, sockets);
    sockets.add(ws);
    clearTimeout(ws.deadline);
    scheduleExpiry(ws);
    send(ws, { type: 'ready', accountId: user.accountId });
    if (sockets.size === 1) connected(user.accountId);
  }

  function handle(ws, message) {
    if (!ws.user) return authorize(ws, message);
    if (ws.user.expiresAt <= Date.now()) return ws.close(4001, 'Session expired');
    const fail = reason => send(ws, { type: 'error', request: message.type, message: reason });
    const { room } = ws;
    switch (message.type) {
      case 'create':
      case 'join': {
        if (room) return fail('Leave the current party first.');
        let next;
        if (message.type === 'create') {
          let code;
          do { code = randomBytes(6).toString('hex').toUpperCase(); } while (rooms.has(code));
          next = { code, peers: new Map() };
          rooms.set(code, next);
        } else {
          next = typeof message.code === 'string' && rooms.get(message.code.trim().toUpperCase());
          if (!next) return fail('Check the code. That party is no longer available.');
          if (next.peers.size >= ROOM_LIMIT) return fail('This party is full.');
          if ([...next.peers.values()].some(peer => peer.user.accountId === ws.user.accountId)) {
            return fail('You are already in this party on another device.');
          }
        }
        ws.peerId = randomBytes(12).toString('hex');
        ws.room = next;
        ws.muted = false;
        next.peers.set(ws.peerId, ws);
        broadcast(next, true);
        break;
      }
      case 'leave':
        leave(ws);
        send(ws, { type: 'left' });
        break;
      case 'mute':
        if (!room || typeof message.muted !== 'boolean') return fail('Invalid mute request.');
        if (ws.muted !== message.muted) {
          ws.muted = message.muted;
          broadcast(room);
        }
        break;
      case 'signal': {
        const target = room?.peers.get(message.to);
        if (!target || target === ws) return fail('Peer unavailable.');
        const body = signalBody(message);
        if (!body) return fail('Invalid voice signal.');
        send(target, { type: 'signal', from: ws.peerId, ...body });
        break;
      }
      default:
        fail('Unknown event.');
    }
  }

  wss.on('connection', ws => {
    ws.alive = true;
    ws.deadline = setTimeout(() => ws.close(4001, 'Sign in required'), AUTH_TIMEOUT).unref();
    ws.on('pong', () => { ws.alive = true; });
    ws.on('error', () => ws.terminate());
    ws.once('close', () => detach(ws));
    let allowance = 100;
    let last = Date.now();
    ws.on('message', (raw, binary) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      const now = Date.now();
      allowance = Math.min(100, allowance + (now - last) / 50) - 1;
      last = now;
      if (allowance < 0) return ws.close(4008, 'Rate limit');
      if (binary) return ws.close(1003, 'Expected JSON');
      let message;
      try { message = JSON.parse(raw); } catch { return ws.close(1007, 'Invalid JSON'); }
      if (typeof message?.type !== 'string' || message.type.length > 32) return ws.close(1007, 'Invalid event');
      handle(ws, message);
    });
  });

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.alive) ws.terminate();
      else if (ws.readyState === WebSocket.OPEN) {
        ws.alive = false;
        ws.ping();
      }
    }
  }, PING_INTERVAL).unref();

  return {
    notify(accountId, event) {
      for (const ws of users.get(accountId) || []) send(ws, event);
    },
    revoke(tokenHash) {
      for (const ws of wss.clients) {
        if (ws.user?.tokenHash === tokenHash) {
          ws.close(4001, 'Signed out');
          detach(ws);
        }
      }
    },
    close() {
      clearInterval(heartbeat);
      server.off('upgrade', upgrade);
      for (const ws of wss.clients) {
        detach(ws);
        ws.terminate();
      }
      for (const ws of npWss.clients) ws.terminate();
      npWss.close();
      wss.close();
    }
  };
}
