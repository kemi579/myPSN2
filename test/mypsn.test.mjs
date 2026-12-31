import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createMyPsn } from "../src/server.mjs";

async function withServer(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mypsn2-test-"));
  const app = createMyPsn({ config: { dataDir: dir, logDir: path.join(dir, "logs"), region: "KZ", name: "myPSN2" } });
  await new Promise(resolve => app.server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try {
    await fn(base, app);
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function call(base, route, { method = "GET", token, body } = {}) {
  const headers = {};
  if (token) headers.Authorization = "Bearer " + token;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(base + route, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual" });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data, headers: res.headers };
}

async function register(base, onlineId) {
  const res = await call(base, "/freedom/api/register", {
    method: "POST", body: { onlineId, password: "SuperSecretPassword123!" },
  });
  assert.equal(res.status, 201, JSON.stringify(res.data));
  return res.data;
}

test("health, redirects and UI assets", async () => {
  await withServer(async base => {
    const root = await call(base, "/");
    assert.equal(root.status, 302);
    assert.equal(root.headers.get("location"), "/mypsn/");

    const ui = await call(base, "/mypsn/");
    assert.equal(ui.status, 200);
    assert.match(ui.data, /myPSN2/);

    const js = await call(base, "/mypsn/app.js");
    assert.equal(js.status, 200);
    assert.match(js.data, /mypsn\/api\/network/);

    const discover = await call(base, "/mypsn2/discover", { method: "POST", body: {} });
    assert.equal(discover.status, 200);
    assert.equal(discover.data.ok, true);
    assert.equal(discover.data.service, "mypsn2");

    for (const route of ["/freedom/health", "/mypsn/health"]) {
      const health = await call(base, route);
      assert.equal(health.status, 200);
      assert.equal(health.data.ok, true);
      assert.equal(health.data.network, "myPSN2");
      assert.equal(health.data.base, "freedom-network");
      assert.equal(health.data.region, "KZ");
    }
  });
});

test("accounts, presence and social core work through myPSN2", async () => {
  await withServer(async base => {
    const alice = await register(base, "AlicePS5");
    const bob = await register(base, "BobPS5");
    assert.match(alice.token, /^[A-Za-z0-9_-]{43}$/);
    assert.equal((await call(base, "/freedom/api/me", { token: alice.token })).data.user.onlineId, "AlicePS5");

    const presence = await call(base, "/freedom/api/presence", {
      method: "PUT", token: alice.token,
      body: { onlineStatus: "online", platform: "PS5", playingTitleId: "CUSA00001", playingTitleName: "Custom Game" },
    });
    assert.equal(presence.status, 200);
    assert.equal(presence.data.user.playingTitleName, "Custom Game");

    const sent = await call(base, "/freedom/api/friends", { method: "POST", token: alice.token, body: { onlineId: "BobPS5" } });
    assert.equal(sent.status, 200);
    assert.equal(sent.data.outgoing.length, 1);

    const accepted = await call(base, `/freedom/api/friends/${alice.user.accountId}/accept`, { method: "POST", token: bob.token });
    assert.equal(accepted.status, 200);
    assert.equal(accepted.data.friends.length, 1);

    const net = await call(base, "/mypsn/api/network");
    assert.equal(net.data.stats.accounts, 2);
    assert.equal(net.data.stats.online, 1);
    assert.equal(net.data.stats.friendships, 1);
  });
});

test("organization lifecycle, corporate service nodes and permissions", async () => {
  await withServer(async base => {
    const owner = await register(base, "CorpOwner");
    const member = await register(base, "CorpMember");
    const stranger = await register(base, "Stranger");

    assert.equal((await call(base, "/mypsn/api/organizations", {
      method: "POST", body: { name: "Orion Division" },
    })).status, 401);

    const created = await call(base, "/mypsn/api/organizations", {
      method: "POST", token: owner.token,
      body: { name: "Orion Division", region: "KZ", description: "Корпоративный кластер" },
    });
    assert.equal(created.status, 201);
    const org = created.data.organization;
    assert.equal(org.slug, "orion-division");
    assert.equal(org.memberCount, 1);
    assert.equal(org.ownerAccountId, owner.user.accountId);

    const dup = await call(base, "/mypsn/api/organizations", {
      method: "POST", token: member.token, body: { name: "Other", slug: "orion-division" },
    });
    assert.equal(dup.status, 409);

    assert.equal((await call(base, `/mypsn/api/organizations/${org.id}/join`, { method: "POST", token: member.token })).status, 200);
    assert.equal((await call(base, `/mypsn/api/organizations/${org.id}/nodes`, {
      method: "POST", token: member.token, body: { name: "Hack", kind: "game", endpoint: "https://evil.invalid" },
    })).status, 403);

    const node = await call(base, `/mypsn/api/organizations/${org.slug}/nodes`, {
      method: "POST", token: owner.token,
      body: { name: "Almaty Game Node", kind: "game", endpoint: "https://game.orion.example/", region: "KZ", status: "online" },
    });
    assert.equal(node.status, 201);
    assert.equal(node.data.node.endpoint, "https://game.orion.example");

    const badEndpoint = await call(base, `/mypsn/api/organizations/${org.id}/nodes`, {
      method: "POST", token: owner.token,
      body: { name: "Bad", kind: "voice", endpoint: "https://user:pass@example.com" },
    });
    assert.equal(badEndpoint.status, 400);

    const discovery = await call(base, "/mypsn/api/discovery?status=online&kind=game&org=orion-division");
    assert.equal(discovery.status, 200);
    assert.equal(discovery.data.nodes.length, 1);
    assert.equal(discovery.data.nodes[0].organizationSlug, "orion-division");

    const patched = await call(base, `/mypsn/api/organizations/${org.id}/nodes/${node.data.node.id}`, {
      method: "PATCH", token: owner.token, body: { status: "maintenance" },
    });
    assert.equal(patched.data.node.status, "maintenance");
    assert.equal((await call(base, "/mypsn/api/discovery")).data.nodes.length, 0);

    const addedMember = await call(base, `/mypsn/api/organizations/${org.id}/members`, {
      method: "POST", token: owner.token, body: { onlineId: "Stranger", role: "admin" },
    });
    assert.equal(addedMember.status, 200);
    assert.equal(addedMember.data.organization.members.length, 3);

    assert.equal((await call(base, `/mypsn/api/organizations/${org.id}/leave`, { method: "DELETE", token: member.token })).status, 200);
    assert.equal((await call(base, `/mypsn/api/organizations/${org.id}/leave`, { method: "DELETE", token: owner.token })).status, 400);

    assert.equal((await call(base, `/mypsn/api/organizations/${org.id}/nodes/${node.data.node.id}`, {
      method: "DELETE", token: stranger.token,
    })).status, 200);
    const detail = await call(base, `/mypsn/api/organizations/${org.slug}`);
    assert.equal(detail.data.organization.nodeCount, 0);
    assert.equal(detail.data.organization.memberCount, 2);
  });
});
