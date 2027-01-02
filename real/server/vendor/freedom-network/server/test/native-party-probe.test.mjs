import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { WebSocket } from "ws";
import { startTestServer } from "./helpers.mjs";

test("native party probe joins, observes Push2, leaves, and is revocable", { timeout: 30_000 }, async t => {
  const { origin, db, dataDir } = await startTestServer(t, {
    push2Diagnostic: { enabled: true, fqdn: "test.local" },
  });
  const owner = "1000000000000000001";
  const ownerToken = "nativeProbeOwnerTestToken";
  db.prepare("INSERT INTO users(accountId,onlineId,lastOnlineDate) VALUES (?,?,?)")
    .run(owner, "Owner", new Date().toISOString());
  const digest = crypto.createHash("sha256").update(ownerToken).digest("hex");
  writeFileSync(path.join(dataDir, "np_token_bindings.json"),
    JSON.stringify({ tokens: { [digest]: owner } }));

  const tokenFile = path.join(dataDir, "probe-token.txt");
  const provision = path.resolve(import.meta.dirname, "..", "tools", "provision-native-probe.mjs");
  const probe = path.resolve(import.meta.dirname, "..", "tools", "native-party-probe.mjs");
  const provisioned = JSON.parse(execFileSync(process.execPath,
    [provision, "create", dataDir, tokenFile], { encoding: "utf8" }));
  assert.equal(provisioned.tokenFile, tokenFile);
  assert.match(readFileSync(tokenFile, "utf8").trim(), /^[A-Za-z0-9_-]{15}$/);

  const ownerContext = "00000000-0000-4000-8000-000000000003";
  const created = await fetch(origin + "/np/sessionManager/v2/partySessions", {
    method: "POST",
    headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ v2PartySessions: [{ visibilityType: "PUBLIC", joinableUserType: "ANYONE", sessionType: "ROOM", members: [{
      accountId: "me", platform: "PS5", voiceChatActivated: true,
      pushContexts: [{ contextId: ownerContext }],
    }] }] }),
  });
  assert.equal(created.status, 200);
  const party = (await created.json()).v2PartySessions[0];

  const ownerSocket = new WebSocket(origin.replace(/^http/, "ws") + "/np/pushNotification",
    ["np-pushpacket"], { headers: { Authorization: `Bearer ${ownerToken}` } });
  t.after(() => ownerSocket.terminate());
  await once(ownerSocket, "open");
  const ownerFrames = [];
  ownerSocket.on("message", bytes => ownerFrames.push(JSON.parse(bytes.toString())));

  const child = spawn(process.execPath, [probe, "--origin", origin,
    "--party", party.sessionId, "--account", provisioned.accountId,
    "--token-file", tokenFile, "--duration-seconds", "10"],
  { cwd: path.dirname(probe), stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  let errors = "";
  child.stdout.setEncoding("utf8").on("data", chunk => { output += chunk; });
  child.stderr.setEncoding("utf8").on("data", chunk => { errors += chunk; });
  const watchdog = setTimeout(() => child.kill("SIGTERM"), 20_000);
  let code;
  try { [code] = await once(child, "close"); }
  finally { clearTimeout(watchdog); }
  assert.equal(code, 0, errors || output);
  const events = output.trim().split("\n").map(line => JSON.parse(line));
  assert.ok(events.some(event => event.event === "push2_connected"));
  assert.ok(events.some(event => event.event === "joined" && event.memberCount === 2));
  assert.ok(events.some(event => event.event === "left" && event.status === 200));
  assert.ok(events.some(event => event.event === "summary" && !event.cleanupFailed));
  assert.ok(ownerFrames.some(frame => frame.dataType ===
    "psn:sessionManager:sys:v2:ps:members:created" &&
    frame.body.data.members[0].accountId === provisioned.accountId &&
    frame.body.data.members[0].voiceChatActivated === true));

  const after = await fetch(origin + `/np/sessionManager/v2/partySessions/${party.sessionId}`, {
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  assert.equal(after.status, 200);
  assert.deepEqual((await after.json()).v2PartySessions[0].members.map(member => member.accountId), [owner]);
  const revoked = JSON.parse(execFileSync(process.execPath,
    [provision, "revoke", dataDir, provisioned.accountId, tokenFile], { encoding: "utf8" }));
  assert.deepEqual(revoked, { accountId: provisioned.accountId, revoked: true });
  assert.equal(db.prepare("SELECT 1 FROM users WHERE accountId=?").get(provisioned.accountId), undefined);
});
