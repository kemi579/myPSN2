import { test } from "node:test";
import assert from "node:assert/strict";
import { createInviteCodes } from "../invite-codes.mjs";
import { startTestServer } from "./helpers.mjs";

test("short invitation is single-use and stays available after ID collision", async t => {
  const { base, db } = await startTestServer(t, { inviteCode: "operator-master" });
  const invites = createInviteCodes(db, "operator-master");
  const one = invites.issue().code;
  assert.match(one, /^[A-HJ-NP-Z2-9]{8}$/);
  async function register(onlineId, inviteCode) {
    const result = await fetch(base + "/console/register", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ onlineId, password: "test-only-passphrase", inviteCode }),
    });
    return result.status;
  }
  assert.equal(await register("InviteOne", one), 201);
  assert.equal(await register("InviteTwo", one), 403);
  const two = invites.issue().code;
  assert.equal(await register("InviteOne", two), 409);
  assert.equal(await register("InviteTwo", two), 201);
  assert.equal(await register("InviteThree", two), 403);
});
