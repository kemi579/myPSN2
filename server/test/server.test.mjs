import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createMyPsnServer } from "../server.mjs";

const DB = path.join(import.meta.dirname, ".tmp-test.db");
let base;

async function req(method, pathname, body) {
  const res = await fetch(base + pathname, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

let server;
before(async () => {
  await fs.rm(DB, { force: true });
  server = createMyPsnServer({ dbPath: DB });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

test("register issues a stable account id", async () => {
  const a = await req("POST", "/mypsn2/register", { onlineId: "Kemix" });
  assert.equal(a.status, 201);
  assert.equal(a.json.ok, true);
  assert.match(a.json.accountIdHex, /^0x[0-9a-f]+$/);
  const b = await req("POST", "/mypsn2/register", { onlineId: "Kemix" });
  assert.equal(b.status, 200);
  assert.equal(b.json.accountIdHex, a.json.accountIdHex);
  assert.equal(b.json.accountIdDec, a.json.accountIdDec);
});

test("register rejects bad online ids", async () => {
  const r = await req("POST", "/mypsn2/register", { onlineId: "bad id!" });
  assert.equal(r.status, 400);
});

test("activator account lookup mirrors register", async () => {
  const reg = await req("POST", "/mypsn2/register", { onlineId: "RoomMate" });
  const got = await req("GET", `/mypsn2/activator/account?onlineId=${reg.json.onlineId}`);
  assert.equal(got.status, 200);
  assert.equal(got.json.accountIdDec, reg.json.accountIdDec);
  const missing = await req("GET", "/mypsn2/activator/account?onlineId=Nobody");
  assert.equal(missing.status, 404);
});

test("presence round-trips and defaults offline", async () => {
  await req("POST", "/mypsn2/register", { onlineId: "OnlineUser" });
  const before = await req("GET", "/mypsn2/presence?onlineId=OnlineUser");
  assert.equal(before.json.status, "offline");
  const set = await req("POST", "/mypsn2/presence", { onlineId: "OnlineUser", status: "online" });
  assert.equal(set.status, 200);
  const after = await req("GET", "/mypsn2/presence?onlineId=OnlineUser");
  assert.equal(after.json.status, "online");
  const bad = await req("POST", "/mypsn2/presence", { onlineId: "OnlineUser", status: "busy" });
  assert.equal(bad.status, 400);
});

test("rooms: create, list, join, leave", async () => {
  await req("POST", "/mypsn2/register", { onlineId: "HostUser" });
  await req("POST", "/mypsn2/register", { onlineId: "GuestUser" });
  const created = await req("POST", "/mypsn2/rooms", { onlineId: "HostUser", name: "Lobby Alpha" });
  assert.equal(created.status, 201);
  assert.equal(created.json.room.name, "Lobby Alpha");
  assert.deepEqual(created.json.room.members, ["HostUser"]);

  created.json.room.id.length; // touch id
  const listed = await req("GET", "/mypsn2/rooms");
  assert.equal(listed.json.rooms.length, 1);

  const joined = await req("POST", "/mypsn2/rooms/join", { onlineId: "GuestUser", roomId: created.json.room.id });
  assert.deepEqual(joined.json.room.members, ["HostUser", "GuestUser"]);

  await req("POST", "/mypsn2/rooms/leave", { onlineId: "GuestUser", roomId: created.json.room.id });
  const left = await req("POST", "/mypsn2/rooms/leave", { onlineId: "HostUser", roomId: created.json.room.id });
  assert.deepEqual(left.json.room.members, []);
  const gone = await req("GET", "/mypsn2/rooms");
  assert.equal(gone.json.rooms.length, 0);

  const nobody = await req("POST", "/mypsn2/rooms", { onlineId: "Nobody", name: "X" });
  assert.equal(nobody.status, 404);
});

test("rooms persist across restart", async () => {
  await req("POST", "/mypsn2/register", { onlineId: "PersistUser" });
  const created = await req("POST", "/mypsn2/rooms", { onlineId: "PersistUser", name: "Persistent Room" });
  assert.equal(created.status, 201);

  await new Promise((resolve) => server.close(resolve));
  const server2 = createMyPsnServer({ dbPath: DB });
  await new Promise((resolve) => server2.listen(0, "127.0.0.1", resolve));
  const base2 = `http://127.0.0.1:${server2.address().port}`;
  const list = await (await fetch(base2 + "/mypsn2/rooms")).json();
  assert.equal(list.rooms.length, 1);
  assert.equal(list.rooms[0].name, "Persistent Room");
  assert.deepEqual(list.rooms[0].members, ["PersistUser"]);
  assert.equal(list.rooms[0].memberCount, 1);
  await new Promise((resolve) => server2.close(resolve));

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  await req("POST", "/mypsn2/rooms/leave", { onlineId: "PersistUser", roomId: created.json.room.id });
});

test("site page serves rooms UI at /", async () => {
  const res = await fetch(base + "/");
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /Find a room/);
  assert.match(html, /Create room/);
});
