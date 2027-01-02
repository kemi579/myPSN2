import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { WebSocket } from "ws";
import { startTestServer } from "./helpers.mjs";

function attempt(origin) {
  const socket = new WebSocket(origin.replace(/^http/, "ws") + "/np/ws");
  return new Promise(resolve => {
    socket.on("open", () => resolve({ status: 101, socket }));
    socket.on("unexpected-response", (_request, response) => {
      response.resume();
      resolve({ status: response.statusCode, socket });
    });
    socket.on("error", () => {});
  });
}

test("unverified NP WebSocket capture is disabled by default", async t => {
  const { origin, logDir } = await startTestServer(t);
  assert.equal((await attempt(origin)).status, 404);
  await assert.rejects(readFile(path.join(logDir, "np_ws_frames.jsonl"), "utf8"), { code: "ENOENT" });
});

test("opt-in NP WebSocket records only bounded frame metadata and never echoes", async t => {
  const { origin, logDir } = await startTestServer(t, { npWsDiagnostic: true });
  const accepted = await attempt(origin);
  assert.equal(accepted.status, 101);
  const ws = accepted.socket;
  t.after(() => ws.terminate());
  let messages = 0;
  ws.on("message", () => { messages++; });
  ws.send("PRIVATE_FRAME_PAYLOAD");
  ws.send(Buffer.from([0xde, 0xad, 0xbe, 0xef]));
  await new Promise(resolve => setTimeout(resolve, 75));
  assert.equal(messages, 0);
  const closed = once(ws, "close", { signal: AbortSignal.timeout(2000) });
  ws.close();
  await closed;
  const log = await readFile(path.join(logDir, "np_ws_frames.jsonl"), "utf8");
  const entries = log.trim().split("\n").map(JSON.parse);
  assert.deepEqual(entries.filter(entry => entry.kind === "frame").map(({ length, binary }) => ({ length, binary })), [
    { length: 21, binary: false }, { length: 4, binary: true },
  ]);
  assert.equal(log.includes("PRIVATE_FRAME_PAYLOAD"), false);
  assert.equal(log.includes("deadbeef"), false);
});

test("NP WebSocket diagnostic limits connections, frame size and rate", async t => {
  const { origin } = await startTestServer(t, { npWsDiagnostic: true });
  const peers = [];
  t.after(() => peers.forEach(ws => ws.terminate()));
  for (let i = 0; i < 4; i++) {
    const accepted = await attempt(origin);
    assert.equal(accepted.status, 101);
    peers.push(accepted.socket);
  }
  assert.equal((await attempt(origin)).status, 503);
  const oversized = once(peers[0], "close", { signal: AbortSignal.timeout(2000) });
  peers[0].send("x".repeat(8193));
  assert.equal((await oversized)[0], 1009);
  const rateLimited = once(peers[1], "close", { signal: AbortSignal.timeout(2000) });
  for (let i = 0; i < 30; i++) peers[1].send("x");
  assert.equal((await rateLimited)[0], 1008);
});
