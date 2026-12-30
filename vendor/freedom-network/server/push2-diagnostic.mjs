import { appendFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import path from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import { HttpError, readJson } from "./http.mjs";

const ROUTE = "/np/pushNotification";
const RELAY_POLL_ROUTE = "/np/pushRelay/poll";
const RELAY_ACK_ROUTE = "/np/pushRelay/ack";
const WINDOW_MS = 60_000;
const MAX_UPGRADES_PER_MINUTE = 12;
const MAX_FRAMES_PER_MINUTE = 120;
const MAX_CONNECTIONS = 16;
const MAX_SOURCES = 4096;
const MAX_PENDING_BYTES = 4 * 1024 * 1024;
const MAX_PENDING_PER_ACCOUNT = 32;
const PARTY_STATE_TTL_MS = 5 * 60_000;
const SIGNALING_TTL_MS = 30_000;
const RELAY_ACTIVE_TTL_MS = 5 * 60_000;
const RELAY_LEASE_MS = 10_000;
const MAX_RELAY_EVENTS_PER_POLL = 8;
const MAX_RELAY_ACTIVE_ACCOUNTS = 4096;
// The console HTTP transport rejects bodies above 64 KiB. Leave headroom
// for response framing and future fields so one busy poll stays consumable.
const MAX_RELAY_RESPONSE_BYTES = 60 * 1024;

function eventTtl(event) {
  return /:customMessage(?::noSeq)?:created$/.test(event.dataType || "") ?
    SIGNALING_TTL_MS : PARTY_STATE_TTL_MS;
}

function validFqdn(value) {
  return typeof value === "string" && value.length <= 253 &&
    value.split(".").length >= 2 &&
    value.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label));
}

function reply(res, status, body) {
  replyBytes(res, status, Buffer.from(JSON.stringify(body)));
}

function replyBytes(res, status, bytes) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": bytes.length,
    "Cache-Control": "no-store",
  });
  res.end(bytes);
}

function reject(socket, status, reason) {
  socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

// Authenticated transport scaffold. Outbound delivery is available only to
// server-side callers; native event payload construction is handled separately.
// Inbound frame content is never logged or echoed.
export function createPush2Diagnostic({
  logDir, enabled = false, fqdn = "", boundAccountId, canDeliver = () => true,
  clock = Date.now,
}) {
  if (enabled && typeof boundAccountId !== "function") throw new Error("Push2 diagnostic requires bound NP authentication.");
  if (fqdn && !validFqdn(fqdn)) throw new Error("Push2 diagnostic fqdn must be a DNS hostname without a scheme or port.");

  const wss = new WebSocketServer({
    noServer: true, maxPayload: 64 * 1024, perMessageDeflate: false,
    handleProtocols: protocols => protocols.has("np-pushpacket") ? "np-pushpacket" : false,
  });
  const upgrades = new Map();
  const subscribers = new Map();
  const pending = new Map();
  const relayActive = new Map();
  const relayPending = new Map();
  let pendingBytes = 0;
  let relayPendingBytes = 0;
  function discard(accountId, index = 0) {
    const list = pending.get(accountId);
    if (!list) return;
    const [item] = list.splice(index, 1);
    if (item) pendingBytes -= item.bytes;
    if (!list.length) pending.delete(accountId);
  }
  function prunePending(time = Date.now()) {
    for (const [accountId, list] of pending) {
      for (let i = list.length - 1; i >= 0; i--) {
        if (list[i].expiresAt <= time) discard(accountId, i);
      }
    }
  }
  function discardRelay(accountId, index = 0) {
    const list = relayPending.get(accountId);
    if (!list) return;
    const [item] = list.splice(index, 1);
    if (item) relayPendingBytes -= item.bytes;
    if (!list.length) relayPending.delete(accountId);
  }
  function pruneRelay(time = clock()) {
    for (const [accountId, until] of relayActive) {
      if (until <= time) relayActive.delete(accountId);
    }
    for (const [accountId, list] of relayPending) {
      for (let i = list.length - 1; i >= 0; i--) {
        if (list[i].expiresAt <= time || !canDeliver(accountId, list[i].event)) {
          discardRelay(accountId, i);
        }
      }
    }
  }
  function queueRelay(accountId, id, frame, event) {
    const time = clock();
    pruneRelay(time);
    if ((relayActive.get(accountId) || 0) <= time) return;
    const bytes = Buffer.byteLength(frame);
    const oneEvent = `{"events":[{"id":${JSON.stringify(id)},"payload":${frame}}],"leaseMs":${RELAY_LEASE_MS}}`;
    if (Buffer.byteLength(oneEvent) > MAX_RELAY_RESPONSE_BYTES) return;
    if (bytes > MAX_PENDING_BYTES) return;
    if (!relayPending.has(accountId)) relayPending.set(accountId, []);
    while ((relayPending.get(accountId)?.length || 0) >= MAX_PENDING_PER_ACCOUNT) discardRelay(accountId);
    while (relayPendingBytes + bytes > MAX_PENDING_BYTES) {
      let oldestAccount;
      let oldestTime = Infinity;
      for (const [account, list] of relayPending) {
        if (list[0].queuedAt < oldestTime) {
          oldestTime = list[0].queuedAt;
          oldestAccount = account;
        }
      }
      if (!oldestAccount) break;
      discardRelay(oldestAccount);
    }
    if (!relayPending.has(accountId)) relayPending.set(accountId, []);
    relayPending.get(accountId).push({
      id, frame, event, bytes, queuedAt: time, leasedUntil: 0,
      expiresAt: time + eventTtl(event),
    });
    relayPendingBytes += bytes;
  }
  function queue(accountId, id, frame, event) {
    const time = Date.now();
    prunePending(time);
    const bytes = Buffer.byteLength(frame);
    if (bytes > MAX_PENDING_BYTES) return;
    if (!pending.has(accountId)) pending.set(accountId, []);
    while ((pending.get(accountId)?.length || 0) >= MAX_PENDING_PER_ACCOUNT) discard(accountId);
    while (pendingBytes + bytes > MAX_PENDING_BYTES) {
      let oldestAccount;
      let oldestTime = Infinity;
      for (const [id, list] of pending) {
        if (list[0].queuedAt < oldestTime) {
          oldestTime = list[0].queuedAt;
          oldestAccount = id;
        }
      }
      if (!oldestAccount) break;
      discard(oldestAccount);
    }
    if (!pending.has(accountId)) pending.set(accountId, []);
    pending.get(accountId).push({
      id, frame, event, bytes, queuedAt: time,
      expiresAt: time + eventTtl(event),
    });
    pendingBytes += bytes;
  }
  const sweep = enabled ? setInterval(() => {
    const time = Date.now();
    for (const [source, attempts] of upgrades) {
      const recent = attempts.filter(attempt => time - attempt < WINDOW_MS);
      if (recent.length) upgrades.set(source, recent);
      else upgrades.delete(source);
    }
    prunePending(time);
    pruneRelay(clock());
  }, WINDOW_MS).unref() : null;

  function log(entry) {
    try {
      appendFileSync(path.join(logDir, "np_push2_diag.jsonl"),
        JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n", { mode: 0o600 });
    } catch (err) {
      console.error("[PUSH2] diagnostic log write failed:", err.code || err.name);
    }
  }

  function headerNames(req) {
    // Header names establish the handshake shape without persisting credentials.
    return Object.keys(req.headers).filter(name => name !== "authorization" && name !== "cookie").sort();
  }

  function handleDiscovery(req, res) {
    log({ kind: "discovery", method: req.method, headerNames: headerNames(req) });
    if (req.method !== "GET") {
      res.setHeader("Allow", "GET");
      return reply(res, 405, { error: "Method not allowed." });
    }
    if (!fqdn) return reply(res, 503, { error: "Push2 diagnostic fqdn is not configured." });
    // 120/180 are the firmware's observed retry fallbacks. The four keepalive
    // fields are intentionally omitted so the firmware uses its own defaults.
    return reply(res, 200, { fqdn, retryIntervalMin: 120, retryIntervalMax: 180 });
  }

  async function handleRelay(req, res, pathname) {
    if ((pathname === RELAY_POLL_ROUTE && req.method !== "GET") ||
        (pathname === RELAY_ACK_ROUTE && req.method !== "POST")) {
      res.setHeader("Allow", pathname === RELAY_POLL_ROUTE ? "GET" : "POST");
      return reply(res, 405, { error: "Method not allowed." });
    }
    const accountId = boundAccountId(req);
    if (!accountId) return reply(res, 401, { error: "Bound NP token required." });
    const id = String(accountId);
    const time = clock();
    pruneRelay(time);
    if (pathname === RELAY_POLL_ROUTE) {
      if (!relayActive.has(id) && relayActive.size >= MAX_RELAY_ACTIVE_ACCOUNTS) {
        return reply(res, 429, { error: "Relay subscriber limit reached." });
      }
      relayActive.set(id, time + RELAY_ACTIVE_TTL_MS);
      const selected = [];
      const frames = [];
      let responseBytes = Buffer.byteLength(`{"events":[],"leaseMs":${RELAY_LEASE_MS}}`);
      for (const item of relayPending.get(id) || []) {
        if (item.leasedUntil > time) continue;
        const frame = `{"id":${JSON.stringify(item.id)},"payload":${item.frame}}`;
        const frameBytes = Buffer.byteLength(frame) + (frames.length ? 1 : 0);
        if (responseBytes + frameBytes > MAX_RELAY_RESPONSE_BYTES) continue;
        item.leasedUntil = time + RELAY_LEASE_MS;
        selected.push(item);
        frames.push(frame);
        responseBytes += frameBytes;
        if (selected.length >= MAX_RELAY_EVENTS_PER_POLL) break;
      }
      // Preserve JSON.rawJSON account IDs from native Push2 frames. Parsing and
      // re-stringifying would round 19-digit PSN account numbers in JavaScript.
      return replyBytes(res, 200, Buffer.from(`{"events":[${frames.join(",")}],"leaseMs":${RELAY_LEASE_MS}}`));
    }
    const body = await readJson(req);
    if (!Array.isArray(body.ids) || body.ids.length < 1 ||
        body.ids.length > MAX_RELAY_EVENTS_PER_POLL ||
        body.ids.some(value => typeof value !== "string" ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value))) {
      throw new HttpError(400, "Expected 1 to 8 relay event IDs.");
    }
    const ids = new Set(body.ids);
    const acknowledgedIds = new Set();
    let acked = 0;
    const list = relayPending.get(id) || [];
    for (let i = list.length - 1; i >= 0; i--) {
      if (ids.has(list[i].id)) {
        acknowledgedIds.add(list[i].id);
        discardRelay(id, i);
        acked++;
      }
    }
    // A later native WebSocket must not replay an event the relay has already
    // acknowledged as injected into the daemon.
    const fallback = pending.get(id) || [];
    for (let i = fallback.length - 1; i >= 0; i--) {
      if (acknowledgedIds.has(fallback[i].id)) discard(id, i);
    }
    return reply(res, 200, { acked });
  }

  function upgrade(req, socket, head) {
    const names = headerNames(req);
    const credentialForm = !req.headers.authorization ? "absent" :
      /^Bearer [A-Za-z0-9_-]{1,256}$/i.test(req.headers.authorization) ? "bearer" : "other";
    const fail = (status, reason, category) => {
      log({ kind: "upgrade", result: category, credentialForm, headerNames: names });
      reject(socket, status, reason);
    };
    if (req.method !== "GET" || req.url?.split("?", 1)[0] !== ROUTE) {
      return fail(400, "Bad Request", "request");
    }
    if (!fqdn) return fail(503, "Service Unavailable", "unconfigured");
    const peer = socket.remoteAddress || "unknown";
    const forwarded = req.headers["x-real-ip"];
    const source = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(peer) &&
      typeof forwarded === "string" && isIP(forwarded) ? forwarded : peer;
    const time = Date.now();
    if (!upgrades.has(source) && upgrades.size >= MAX_SOURCES) {
      return fail(429, "Too Many Requests", "source_limit");
    }
    const recent = (upgrades.get(source) || []).filter(t => time - t < WINDOW_MS);
    recent.push(time);
    upgrades.set(source, recent);
    if (recent.length > MAX_UPGRADES_PER_MINUTE || wss.clients.size >= MAX_CONNECTIONS) {
      return fail(429, "Too Many Requests", "rate_limited");
    }
    const offered = String(req.headers["sec-websocket-protocol"] || "").split(",").map(s => s.trim());
    if (!offered.includes("np-pushpacket")) return fail(400, "Bad Request", "protocol");
    const accountId = boundAccountId(req);
    if (!accountId) return fail(401, "Unauthorized", "auth");
    wss.handleUpgrade(req, socket, head, ws => {
      log({ kind: "upgrade", result: "bound", credentialForm, headerNames: names });
      wss.emit("connection", ws, String(accountId));
    });
  }

  wss.on("connection", (ws, accountId) => {
    if (!subscribers.has(accountId)) subscribers.set(accountId, new Set());
    subscribers.get(accountId).add(ws);
    prunePending();
    for (const item of pending.get(accountId) || []) {
      if (canDeliver(accountId, item.event)) ws.send(item.frame);
    }
    while (pending.has(accountId)) discard(accountId);
    let frameWindow = Date.now();
    let frameCount = 0;
    ws.on("message", (data, isBinary) => {
      const time = Date.now();
      if (time - frameWindow >= WINDOW_MS) {
        frameWindow = time;
        frameCount = 0;
      }
      frameCount++;
      log({ kind: "frame", binary: isBinary, length: data.length });
      if (frameCount > MAX_FRAMES_PER_MINUTE) ws.close(1008, "Rate limit");
    });
    ws.on("close", code => {
      const sockets = subscribers.get(accountId);
      sockets?.delete(ws);
      if (sockets?.size === 0) subscribers.delete(accountId);
      log({ kind: "close", code });
    });
    ws.on("error", () => {});
  });

  return {
    enabled,
    handleDiscovery,
    handleRelay,
    upgrade,
    publish(accountId, event) {
      if (!enabled) return 0;
      if (!accountId || !event || typeof event !== "object" || Array.isArray(event)) {
        throw new TypeError("Push2 publication requires an account ID and event object.");
      }
      const frame = JSON.stringify(event);
      if (Buffer.byteLength(frame) > 64 * 1024) throw new RangeError("Push2 event exceeds frame limit.");
      const recipient = String(accountId);
      const allowed = canDeliver(recipient, event);
      const id = randomUUID();
      if (allowed) queueRelay(recipient, id, frame, event);
      let delivered = 0;
      if (allowed) {
        for (const ws of subscribers.get(recipient) || []) {
          if (ws.readyState === WebSocket.OPEN) { ws.send(frame); delivered++; }
        }
      }
      if (!delivered && allowed) queue(recipient, id, frame, event);
      return delivered;
    },
    close() {
      if (sweep) clearInterval(sweep);
      for (const ws of wss.clients) ws.terminate();
      wss.close();
      upgrades.clear();
      subscribers.clear();
      pending.clear();
      pendingBytes = 0;
      relayActive.clear();
      relayPending.clear();
      relayPendingBytes = 0;
    },
  };
}
