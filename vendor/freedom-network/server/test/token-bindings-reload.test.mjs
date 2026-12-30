import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { renameSync, statSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { startTestServer } from "./helpers.mjs";

test("atomic NP binding replacement is visible even with an unchanged mtime", async t => {
  const { origin, dataDir, db } = await startTestServer(t);
  const ids = ["1000000000000000001", "1000000000000000002"];
  for (const [index, id] of ids.entries()) {
    db.prepare("INSERT INTO users(accountId,onlineId,lastOnlineDate) VALUES (?,?,?)")
      .run(id, `BindingUser${index}`, new Date().toISOString());
  }
  const file = path.join(dataDir, "np_token_bindings.json");
  const tokens = ["firstNPToken001", "secondNPToken02"];
  const digest = token => createHash("sha256").update(token).digest("hex");
  const put = (target, token, id) => writeFileSync(target,
    JSON.stringify({ tokens: { [digest(token)]: id } }));
  const profile = async token => {
    const res = await fetch(origin + "/np/userProfile/v1/internal/users/me/profile", {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(res.status, 200);
    return (await res.json()).accountId;
  };

  put(file, tokens[0], ids[0]);
  const timestamp = new Date("2026-01-01T00:00:00.000Z");
  utimesSync(file, timestamp, timestamp);
  assert.equal(await profile(tokens[0]), ids[0]);
  const previous = statSync(file);
  const temporary = `${file}.next`;
  put(temporary, tokens[1], ids[1]);
  utimesSync(temporary, previous.atime, previous.mtime);
  renameSync(temporary, file);
  assert.equal(statSync(file).mtimeMs, previous.mtimeMs);
  assert.equal(await profile(tokens[1]), ids[1]);
});
