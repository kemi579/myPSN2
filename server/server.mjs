// myPSN2 server — built from scratch for the MangoScango fork (../).
//
// Zero dependencies: node:http + node:sqlite (Node >= 22.5). It speaks
// exactly what the fork's "myPSN2 link" panel (assets/index.html) expects:
//   GET  /freedom/health                      panel health check
//   GET|POST /mypsn2/discover                 LAN discovery token
//   POST /mypsn2/register {onlineId}          issue/return an Account ID
//   GET  /mypsn2/activator/account?onlineId=  the issued Account ID
//   GET  /mypsn2/activator/avatar?onlineId=   profile avatar (404 until set)
//   POST /mypsn2/presence {onlineId,status}   online status reported by UI
//   GET  /mypsn2/presence?onlineId=           read it back
//   POST /mypsn2/rooms {onlineId,name}        create a room (text list for now)
//   GET  /mypsn2/rooms                        list rooms + members
//   POST /mypsn2/rooms/join|leave {onlineId,roomId}
//
// Users persist in SQLite (MYPSN2_DB or ./data/mypsn2.db); rooms are
// in-memory for now (voice/chat joins later). All responses carry
// CORS * because the caller is the fork's browser UI on another origin.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

const STATUSES = new Set(["online", "offline", "away", "invisible"]);
const ONLINE_ID_RE = /^[A-Za-z0-9_.\-]{1,32}$/;

export function createMyPsnServer({ dbPath } = {}) {
  const file = dbPath || path.resolve(process.env.MYPSN2_DB || "./data/mypsn2.db");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE IF NOT EXISTS users (
    online_id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL UNIQUE,
    presence TEXT NOT NULL DEFAULT 'offline',
    updated_at TEXT NOT NULL
  )`);

  const rooms = new Map(); // id -> { id, name, owner, members: Set<string> }
  const now = () => new Date().toISOString();
  const genAccountId = () =>
    (1000000000000000000n + (BigInt(randomBytes(8).readBigUInt64BE()) % 8000000000000000000n)).toString();
  const userRow = (onlineId) =>
    onlineId ? db.prepare("SELECT * FROM users WHERE online_id=?").get(onlineId) : null;
  const accountPayload = (row) => ({
    ok: true,
    onlineId: row.online_id,
    accountIdDec: String(row.account_id),
    accountIdHex: "0x" + BigInt(row.account_id).toString(16),
  });
  const roomPayload = (r) => ({ id: r.id, name: r.name, owner: r.owner, members: [...r.members] });
  const setPresence = (onlineId, status) =>
    db.prepare("UPDATE users SET presence=?, updated_at=? WHERE online_id=?").run(status, now(), onlineId);

  function send(res, status, obj, type = "application/json") {
    const body = type === "application/json" ? JSON.stringify(obj) : obj;
    res.writeHead(status, {
      "Content-Type": type,
      "Cache-Control": "no-cache",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    });
    res.end(body);
  }
  const fail = (res, status, error) => send(res, status, { ok: false, error });

  async function readBody(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 65536) throw new Error("body too large");
      chunks.push(chunk);
    }
    if (!chunks.length) return {};
    try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
    catch { throw new Error("invalid JSON"); }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://localhost");
      const p = url.pathname;
      const method = req.method || "GET";

      if (method === "OPTIONS") {
        res.writeHead(204, {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type",
          "Access-Control-Max-Age": "86400",
        });
        return res.end();
      }

      if (p === "/" && method === "GET") {
        return send(res, 200,
          "<!doctype html><title>myPSN2 server</title><h1>myPSN2 server running</h1>" +
          "<p>MangoScango fork companion. Health: /freedom/health · Rooms: /mypsn2/rooms</p>",
          "text/html; charset=utf-8");
      }

      if (p === "/mypsn2/discover") {
        if (method !== "GET" && method !== "POST") return fail(res, 405, "method not allowed");
        return send(res, 200, { ok: true, service: "mypsn2", v: 2 });
      }

      if (p === "/freedom/health") {
        const accounts = db.prepare("SELECT COUNT(*) AS c FROM users").get().c;
        const online = db.prepare("SELECT COUNT(*) AS c FROM users WHERE presence!='offline'").get().c;
        return send(res, 200, {
          ok: true, network: "myPSN2", version: "0.1.0",
          accounts, online, consoleIp: null, activatorUrl: null,
        });
      }

      if (p === "/mypsn2/register") {
        if (method !== "POST") return fail(res, 405, "method not allowed");
        const { onlineId } = await readBody(req);
        if (!ONLINE_ID_RE.test(onlineId || "")) return fail(res, 400, "invalid onlineId");
        let row = userRow(onlineId);
        if (!row) {
          db.prepare("INSERT INTO users (online_id, account_id, presence, updated_at) VALUES (?,?,?,?)")
            .run(onlineId, genAccountId(), "offline", now());
          row = userRow(onlineId);
          return send(res, 201, accountPayload(row));
        }
        return send(res, 200, accountPayload(row));
      }

      if (p === "/mypsn2/activator/account") {
        const onlineId = url.searchParams.get("onlineId") || "";
        if (!onlineId) return fail(res, 400, "onlineId is required");
        const row = userRow(onlineId);
        if (!row) return fail(res, 404, "no such myPSN2 user");
        return send(res, 200, accountPayload(row));
      }

      if (p === "/mypsn2/activator/avatar") {
        const onlineId = url.searchParams.get("onlineId") || "";
        if (!onlineId) return fail(res, 400, "onlineId is required");
        if (!userRow(onlineId)) return fail(res, 404, "no such myPSN2 user");
        return fail(res, 404, "no custom avatar");
      }

      if (p === "/mypsn2/presence") {
        if (method === "POST") {
          const { onlineId, status } = await readBody(req);
          if (!userRow(onlineId)) return fail(res, 404, "no such myPSN2 user");
          if (!STATUSES.has(status)) return fail(res, 400, "invalid status");
          setPresence(onlineId, status);
          return send(res, 200, { ok: true, onlineId, status });
        }
        if (method === "GET") {
          const onlineId = url.searchParams.get("onlineId") || "";
          const row = userRow(onlineId);
          if (!row) return fail(res, 404, "no such myPSN2 user");
          return send(res, 200, { ok: true, onlineId: row.online_id, status: row.presence });
        }
        return fail(res, 405, "method not allowed");
      }

      if (p === "/mypsn2/rooms" || p.startsWith("/mypsn2/rooms/")) {
        if (method === "GET" && p === "/mypsn2/rooms") {
          return send(res, 200, { ok: true, rooms: [...rooms.values()].map(roomPayload) });
        }
        if (method !== "POST") return fail(res, 405, "method not allowed");
        const { onlineId, roomId, name } = await readBody(req);
        if (!userRow(onlineId)) return fail(res, 404, "no such myPSN2 user");

        if (p === "/mypsn2/rooms") {
          const roomName = (name || "").trim();
          if (!roomName || roomName.length > 40) return fail(res, 400, "invalid room name");
          const room = {
            id: randomBytes(4).toString("hex"),
            name: roomName,
            owner: onlineId,
            members: new Set([onlineId]),
          };
          rooms.set(room.id, room);
          setPresence(onlineId, "online");
          return send(res, 201, { ok: true, room: roomPayload(room) });
        }
        const room = rooms.get(roomId);
        if (!room) return fail(res, 404, "no such room");
        if (p === "/mypsn2/rooms/join") {
          room.members.add(onlineId);
          setPresence(onlineId, "online");
          return send(res, 200, { ok: true, room: roomPayload(room) });
        }
        if (p === "/mypsn2/rooms/leave") {
          room.members.delete(onlineId);
          if (!room.members.size) rooms.delete(room.id);
          return send(res, 200, { ok: true, room: roomPayload(room) });
        }
        return fail(res, 404, "unknown activator endpoint");
      }

      return fail(res, 404, "not found");
    } catch (err) {
      return fail(res, 400, err.message || "bad request");
    }
  });

  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT || 9443);
  const server = createMyPsnServer();
  server.listen(port, "0.0.0.0", () => {
    console.log(`myPSN2 server (MangoScango edition) listening on http://0.0.0.0:${port}/`);
  });
}
