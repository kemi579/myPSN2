import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { openDatabase } from "../database.mjs";
import { provisionNpToken } from "../provision-np-token.mjs";

test("provisioning imports a web account and rotates its NP bearer credential", async t => {
  const temp = await mkdtemp(path.join(tmpdir(), "freedom-np-provision-"));
  t.after(() => rm(temp, { recursive: true, force: true, maxRetries: 5 }));
  const webDir = path.join(temp, "web");
  const npDir = path.join(temp, "np");
  const web = openDatabase(webDir);
  const np = openDatabase(npDir);
  const owner = "1000000000000000001";
  const tester = "1000000000000000004";
  const timestamp = new Date().toISOString();
  web.prepare("INSERT INTO users(accountId,onlineId,lastOnlineDate) VALUES (?,?,?)").run(owner, "Owner", timestamp);
  web.prepare("INSERT INTO users(accountId,onlineId,lastOnlineDate) VALUES (?,?,?)").run(tester, "Tester", timestamp);
  web.prepare("INSERT INTO relationships(sender,recipient,accepted) VALUES (?,?,1)").run(owner, tester);
  np.prepare("INSERT INTO users(accountId,onlineId,lastOnlineDate) VALUES (?,?,?)").run(owner, "Owner", timestamp);
  web.close();
  np.close();

  const script = path.resolve(import.meta.dirname, "..", "provision-np-token.mjs");
  const webDbPath = path.join(webDir, "freedom.sqlite");
  const run = () => execFileSync(process.execPath, [script, tester, webDbPath, npDir], { encoding: "utf8" }).trim();
  const first = run().split(" ");
  assert.deepEqual(first.slice(0, 2), [tester, "Tester"]);
  assert.match(first[2], /^[A-Za-z0-9_-]{15}$/);

  const reopened = openDatabase(npDir);
  assert.equal(reopened.prepare("SELECT onlineId FROM users WHERE accountId=?").get(tester).onlineId, "Tester");
  assert.equal(reopened.prepare("SELECT accepted FROM relationships WHERE sender=? AND recipient=?").get(owner, tester).accepted, 1);
  reopened.close();
  const bindingsPath = path.join(npDir, "np_token_bindings.json");
  const digest = token => crypto.createHash("sha256").update(token).digest("hex");
  let bindings = JSON.parse(await readFile(bindingsPath, "utf8"));
  assert.equal(bindings.tokens[digest(first[2])], tester);
  assert.equal(JSON.stringify(bindings).includes(first[2]), false);

  const second = run().split(" ");
  assert.match(second[2], /^[A-Za-z0-9_-]{15}$/);
  assert.notEqual(second[2], first[2]);
  bindings = JSON.parse(await readFile(bindingsPath, "utf8"));
  assert.equal(bindings.tokens[digest(first[2])], undefined);
  assert.equal(bindings.tokens[digest(second[2])], tester);

  const legacy = openDatabase(webDir);
  legacy.prepare("UPDATE users SET onlineId=? WHERE accountId=?").run("L".repeat(17), tester);
  legacy.close();
  assert.throws(() => provisionNpToken(tester, webDbPath, npDir), /3 to 16/);
  assert.deepEqual(JSON.parse(await readFile(bindingsPath, "utf8")), bindings);
});
