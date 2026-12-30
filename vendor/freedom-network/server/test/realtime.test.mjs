import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import { WebSocket } from "ws";
import { startTestServer } from "./helpers.mjs";

async function register(base, onlineId) {
  const result = await fetch(base + "/register", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ onlineId, password: "freedom-test-password" }),
  });
  assert.ok(result.ok);
  return (await result.json()).token;
}

async function connect(t, origin, token) {
  const ws = new WebSocket(origin.replace(/^http/, "ws") + "/freedom/events", { origin });
  t.after(() => ws.terminate());
  const queue = [];
  ws.on("message", raw => queue.push(JSON.parse(raw)));
  const send = message => ws.send(JSON.stringify(message));
  async function next(type) {
    const signal = AbortSignal.timeout(4000);
    while (!queue.some(event => event.type === type)) await once(ws, "message", { signal });
    return queue.splice(queue.findIndex(event => event.type === type), 1)[0];
  }
  await once(ws, "open");
  if (token) {
    send({ type: "auth", token });
    await next("ready");
  }
  return { send, next, ws };
}

test("the first event must authenticate, and sockets enforce message limits", async t => {
  const { origin, base } = await startTestServer(t);
  const denied = new WebSocket(origin.replace(/^http/, "ws") + "/freedom/events", { origin: "https://another.invalid" });
  await once(denied, "error");
  for (const event of [{ type: "create" }, { type: "auth", token: "invalid" }]) {
    const peer = await connect(t, origin);
    peer.send(event);
    assert.equal((await once(peer.ws, "close"))[0], 4001);
  }
  const peer = await connect(t, origin, await register(base, "LargeMessage"));
  peer.send({ type: "signal", data: "x".repeat(33 * 1024) });
  assert.equal((await once(peer.ws, "close"))[0], 1009);
});

test("voice rooms scope signals to members, rotate membership IDs and clean up after logout", async t => {
  const config = {
    FREEDOM_STUN_URLS: "stun:relay.example:3478",
    FREEDOM_TURN_URLS: "turn:relay.example:3478?transport=udp,turn:relay.example:3478?transport=tcp",
    FREEDOM_TURN_SECRET: "test-only-hmac-secret",
  };
  for (const [key, value] of Object.entries(config)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  const { origin, base } = await startTestServer(t);
  const hostToken = await register(base, "Host");
  const host = await connect(t, origin, hostToken);
  const guest = await connect(t, origin, await register(base, "Guest"));
  const outsider = await connect(t, origin, await register(base, "Outsider"));
  host.send({ type: "create" });
  const { code, members, iceServers } = await host.next("party");
  assert.match(code, /^[A-F0-9]{12}$/);
  const { accountId, peerId: hostId } = members[0];
  const [stun, turn] = iceServers;
  assert.deepEqual(stun.urls, [config.FREEDOM_STUN_URLS]);
  assert.deepEqual(turn.urls, config.FREEDOM_TURN_URLS.split(","));
  const [expires, user] = turn.username.split(":");
  assert.equal(user, accountId);
  assert.ok(Math.abs(Number(expires) - Date.now() / 1000 - 3600) < 60);
  assert.equal(turn.credential, createHmac("sha1", config.FREEDOM_TURN_SECRET).update(turn.username).digest("base64"));

  guest.send({ type: "join", code: code.toLowerCase() });
  const party = await guest.next("party");
  assert.deepEqual(party.members, (await host.next("party")).members);
  assert.notEqual(turn.username, party.iceServers[1].username);
  const guestId = party.members.find(m => m.onlineId === "Guest").peerId;
  const description = { type: "offer", sdp: "v=0\r\n" };
  outsider.send({ type: "create" });
  await outsider.next("party");
  outsider.send({ type: "signal", to: hostId, description });
  assert.equal((await outsider.next("error")).request, "signal");
  guest.send({ type: "signal", from: hostId, to: hostId, description });
  assert.deepEqual(await host.next("signal"), { type: "signal", from: guestId, description });
  host.send({ type: "signal", to: guestId, candidate: { candidate: 7 } });
  assert.equal((await host.next("error")).request, "signal");
  const candidate = { candidate: "candidate:abc", sdpMid: "0" };
  host.send({ type: "signal", to: guestId, candidate });
  assert.deepEqual(await guest.next("signal"), { type: "signal", from: hostId, candidate });
  guest.send({ type: "mute", muted: true });
  assert.equal((await host.next("party")).members.find(m => m.peerId === guestId).muted, true);
  await guest.next("party");
  guest.send({ type: "leave" });
  await guest.next("left");
  assert.equal((await host.next("party")).members.length, 1);
  guest.send({ type: "join", code });
  assert.notEqual((await guest.next("party")).members.find(m => m.onlineId === "Guest").peerId, guestId);
  await host.next("party");
  host.send({ type: "signal", to: guestId, candidate });
  assert.equal((await host.next("error")).request, "signal");

  const closed = once(host.ws, "close");
  const response = await fetch(base + "/logout", { method: "POST", headers: { Authorization: "Bearer " + hostToken } });
  assert.ok(response.ok);
  assert.equal((await closed)[0], 4001);
  assert.equal((await guest.next("party")).members.length, 1);
  guest.send({ type: "leave" });
  await guest.next("left");
  guest.send({ type: "join", code });
  assert.equal((await guest.next("error")).request, "join");
});

test("tabs share presence, receive save updates and go offline after the last tab closes", async t => {
  const { base, origin } = await startTestServer(t);
  const token = await register(base, "MultiTab");
  const first = await connect(t, origin, token);
  const second = await connect(t, origin, token);
  const upload = await fetch(base + "/saves/GAME/test.dat", {
    method: "PUT", headers: { Authorization: "Bearer " + token, "Content-Type": "application/octet-stream" },
    body: "test",
  });
  assert.ok(upload.ok);
  await Promise.all([first.next("saves"), second.next("saves")]);
  async function status() {
    const res = await fetch(base + "/me", { headers: { Authorization: "Bearer " + token } });
    return (await res.json()).user.onlineStatus;
  }
  assert.equal(await status(), "online");
  first.ws.close();
  await once(first.ws, "close");
  assert.equal(await status(), "online");
  second.ws.close();
  await once(second.ws, "close");
  assert.equal(await status(), "offline");
});

test("session expiry ends an existing connection", async t => {
  const { base, origin, db } = await startTestServer(t);
  const temp = await register(base, "Expiring");
  db.prepare("UPDATE sessions SET expiresAt=? WHERE accountId=(SELECT accountId FROM users WHERE onlineId=?)")
    .run(Date.now() + 500, "Expiring");
  const expiring = await connect(t, origin, temp);
  assert.equal((await once(expiring.ws, "close", { signal: AbortSignal.timeout(2500) }))[0], 4001);
});
