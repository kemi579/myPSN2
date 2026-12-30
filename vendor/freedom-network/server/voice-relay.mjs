import { randomBytes } from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';

export const VOICE_PATH = '/freedom/voice';
export const VOICE_PARTY_PATH = '/freedom/voice/party';
export const VOICE_HEADER_BYTES = 24;
export const VOICE_PCM_BYTES = 640;
const ROOM_LIMIT = 6;
const AUTH_TIMEOUT = 8_000;
const PING_INTERVAL = 25_000;
const MAX_BUFFERED = 256 * 1024;

// FV01: magic (0..3), version (4), flags (5), header size BE (6..7),
// followed by the authenticated member's 16-byte ID (8..23).
function audioFrame(peerId, pcm) {
  const frame = Buffer.allocUnsafe(VOICE_HEADER_BYTES + pcm.length);
  frame.write('FV01', 0, 'ascii');
  frame[4] = 1;
  frame[5] = 0;
  frame.writeUInt16BE(VOICE_HEADER_BYTES, 6);
  Buffer.from(peerId, 'hex').copy(frame, 8);
  pcm.copy(frame, VOICE_HEADER_BYTES);
  return frame;
}

export function createVoiceRelay({ server, authenticate, hasPartyMember = () => false,
  onPartyJoin = () => {}, onPartyLeave = () => {} }) {
  const wss = new WebSocketServer({
    noServer: true, maxPayload: VOICE_HEADER_BYTES + 1024, perMessageDeflate: false,
  });
  const rooms = new Map();
  const parties = new Map();

  function upgrade(req, socket, head) {
    if (req.url !== VOICE_PATH && req.url !== VOICE_PARTY_PATH) return;
    const origin = req.headers.origin;
    const sameHost = !origin || ['http://', 'https://'].some(s => origin === s + req.headers.host);
    if (!sameHost || wss.clients.size >= 1024) {
      console.error('Voice upgrade rejected', JSON.stringify({ url: req.url, host: req.headers.host, origin, clients: wss.clients.size }));
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, ws => {
      ws.nativePartyOnly = req.url === VOICE_PARTY_PATH;
      wss.emit('connection', ws);
    });
  }
  server.on('upgrade', upgrade);

  function send(ws, message) {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (ws.user?.expiresAt <= Date.now()) return ws.close(4001, 'Session expired');
    if (ws.bufferedAmount > MAX_BUFFERED) return ws.terminate();
    ws.send(JSON.stringify(message));
  }

  function roster(room, recipient) {
    const members = [...room.peers.values()].map(({ peerId, user, muted }) => ({
      peerId, accountId: user.accountId, onlineId: user.onlineId, muted,
    }));
    return { type: 'party', code: room.code, sessionId: room.sessionId,
      selfPeerId: recipient.peerId, members };
  }

  function broadcast(room) {
    for (const ws of room.peers.values()) send(ws, roster(room, ws));
  }

  function leave(ws) {
    const room = ws.room;
    if (!room) return;
    ws.room = null;
    room.peers.delete(ws.peerId);
    if (room.sessionId) onPartyLeave(room.sessionId, ws.user.accountId);
    if (room.peers.size) broadcast(room);
    else if (room.sessionId) parties.delete(room.sessionId);
    else rooms.delete(room.code);
  }

  function scheduleExpiry(ws) {
    const delay = ws.user.expiresAt - Date.now();
    if (delay <= 0) { leave(ws); return ws.close(4001, 'Session expired'); }
    ws.deadline = setTimeout(() => scheduleExpiry(ws), Math.min(delay, 2_147_483_647)).unref();
  }

  function authorize(ws, message) {
    const user = message.type === 'auth' && typeof message.token === 'string'
      && message.token.length <= 1024 && authenticate(message.token, ws.nativePartyOnly);
    if (!user || user.expiresAt <= Date.now()) return ws.close(4001, 'Sign in required');
    ws.user = user;
    clearTimeout(ws.deadline);
    scheduleExpiry(ws);
    send(ws, { type: 'ready', accountId: user.accountId });
  }

  function control(ws, message) {
    if (!ws.user) return authorize(ws, message);
    if (ws.user.expiresAt <= Date.now()) return ws.close(4001, 'Session expired');
    const fail = reason => send(ws, { type: 'error', request: message.type, message: reason });
    switch (message.type) {
      case 'joinParty':
      case 'create':
      case 'join': {
        if (ws.nativePartyOnly && message.type !== 'joinParty') {
          return fail('Native clients must join a party session.');
        }
        const switching = ws.room?.sessionId && message.type === 'joinParty';
        if (ws.room && !switching) return fail('Leave the current voice room first.');
        let room;
        let muted = false;
        let previousPeer = null;
        let newPartyRoom = false;
        if (message.type === 'joinParty') {
          const { sessionId } = message;
          if (typeof sessionId !== 'string' || !/^[0-9a-f-]{36}$/.test(sessionId) ||
              !hasPartyMember(sessionId, ws.user.accountId)) return fail('Join the party first.');
          if (message.muted !== undefined && typeof message.muted !== 'boolean') return fail('Invalid mute state.');
          if (switching && ws.room.sessionId === sessionId) {
            return send(ws, roster(ws.room, ws));
          }
          muted = message.muted === true || Boolean(switching && ws.muted);
          room = parties.get(sessionId);
          // A transport can be half-open for two heartbeat intervals. Only
          // replace the precise previous connection from this login session.
          if (message.previousPeerId !== undefined) {
            if (typeof message.previousPeerId !== 'string' || !/^[a-f0-9]{32}$/.test(message.previousPeerId)) {
              return fail('Invalid previous peer.');
            }
            const old = room?.peers.get(message.previousPeerId);
            if (old) {
              if (!ws.user.tokenHash || old.user.tokenHash !== ws.user.tokenHash ||
                  old.user.accountId !== ws.user.accountId) return fail('Cannot resume this connection.');
              muted ||= old.muted;
              previousPeer = old;
            } else {
              // If the old connection is already gone, default to muted
              // unless the client explicitly supplies its local state.
              muted ||= message.muted !== false;
            }
          }
          if (!room) {
            room = { sessionId, peers: new Map() };
            parties.set(sessionId, room);
            newPartyRoom = true;
          }
        } else if (message.type === 'create') {
          let code;
          do { code = randomBytes(6).toString('hex').toUpperCase(); } while (rooms.has(code));
          room = { code, peers: new Map() };
          rooms.set(code, room);
        } else {
          room = typeof message.code === 'string' && rooms.get(message.code.trim().toUpperCase());
          if (!room) return fail('That voice room is not available.');
        }
        if (room.peers.size - Number(Boolean(previousPeer)) >= (room.sessionId ? 16 : ROOM_LIMIT)) {
          if (newPartyRoom) parties.delete(room.sessionId);
          return fail('This voice room is full.');
        }
        if ([...room.peers.values()].some(peer => peer !== previousPeer && peer.user.accountId === ws.user.accountId)) {
          if (newPartyRoom) parties.delete(room.sessionId);
          return fail('You are already in this voice room.');
        }
        if (room.sessionId && onPartyJoin(room.sessionId, ws.user.accountId) === false) {
          if (newPartyRoom) parties.delete(room.sessionId);
          return fail('Party voice is temporarily unavailable.');
        }
        // Keep the original call on any rejected switch.
        if (switching) leave(ws);
        if (previousPeer) {
          room.peers.delete(previousPeer.peerId);
          previousPeer.room = null;
          onPartyLeave(room.sessionId, previousPeer.user.accountId);
          previousPeer.close(4004, 'Voice connection replaced');
        }
        ws.peerId = randomBytes(16).toString('hex');
        ws.room = room;
        ws.muted = muted;
        room.peers.set(ws.peerId, ws);
        broadcast(room);
        break;
      }
      case 'leave':
        leave(ws);
        send(ws, { type: 'left' });
        break;
      case 'mute':
        if (!ws.room || typeof message.muted !== 'boolean') return fail('Invalid mute request.');
        if (ws.muted !== message.muted) {
          ws.muted = message.muted;
          broadcast(ws.room);
        }
        break;
      default:
        fail('Unknown event.');
    }
  }

  function audio(ws, raw) {
    if (!ws.user) return ws.close(4001, 'Sign in required');
    const now = Date.now();
    if (ws.user.expiresAt <= now) return ws.close(4001, 'Session expired');
    if (!ws.room || raw.length !== VOICE_HEADER_BYTES + VOICE_PCM_BYTES
      || raw.length < VOICE_HEADER_BYTES || raw.toString('ascii', 0, 4) !== 'FV01'
      || raw[4] !== 1 || raw[5] !== 0 || raw.readUInt16BE(6) !== VOICE_HEADER_BYTES
      || raw.toString('hex', 8, 24) !== ws.peerId) {
      return ws.close(1007, 'Invalid voice frame');
    }
    if (ws.muted) return;
    // Rebuild the header so forwarded identity cannot be supplied by a client.
    const frame = audioFrame(ws.peerId, raw.subarray(VOICE_HEADER_BYTES));
    for (const peer of ws.room.peers.values()) {
      if (peer === ws || peer.user.expiresAt <= now) continue;
      if (peer.readyState !== WebSocket.OPEN) continue;
      if (peer.bufferedAmount > MAX_BUFFERED) { peer.terminate(); continue; }
      peer.send(frame);
    }
  }

  wss.on('connection', ws => {
    ws.alive = true;
    ws.deadline = setTimeout(() => ws.close(4001, 'Sign in required'), AUTH_TIMEOUT).unref();
    ws.on('pong', () => { ws.alive = true; });
    ws.on('error', () => ws.terminate());
    ws.once('close', () => { clearTimeout(ws.deadline); leave(ws); });
    let allowance = 100;
    let last = Date.now();
    ws.on('message', (raw, binary) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      const now = Date.now();
      allowance = Math.min(100, allowance + (now - last) / 10) - 1;
      last = now;
      if (allowance < 0) return ws.close(4008, 'Rate limit');
      if (binary) return audio(ws, raw);
      let message;
      try { message = JSON.parse(raw); } catch { return ws.close(1007, 'Invalid JSON'); }
      if (typeof message?.type !== 'string' || message.type.length > 32) return ws.close(1007, 'Invalid event');
      control(ws, message);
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
    removeMember(sessionId, accountId) {
      const room = parties.get(sessionId);
      if (!room) return;
      for (const ws of room.peers.values()) {
        if (ws.user.accountId !== accountId) continue;
        leave(ws);
        ws.close(4003, 'Party membership ended');
      }
    },
    revoke(tokenHash) {
      for (const ws of wss.clients) {
        if (ws.user?.tokenHash === tokenHash) { leave(ws); ws.close(4001, 'Signed out'); }
      }
    },
    close() {
      clearInterval(heartbeat);
      server.off('upgrade', upgrade);
      for (const ws of wss.clients) {
        clearTimeout(ws.deadline);
        leave(ws);
        ws.terminate();
      }
      wss.close();
    },
  };
}
