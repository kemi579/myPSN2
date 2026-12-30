import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { startTestServer } from "./helpers.mjs";

test("party configuration serves the local envelope fixture, including on conditional fetch", {
  skip: !existsSync(new URL("../party_config_sony_v1.env", import.meta.url)) &&
    "Console-derived envelope fixture omitted from public source; see PRIVATE-INPUTS.md",
}, async t => {
  const { origin } = await startTestServer(t);
  const url = `${origin}/envelope2/party/np/v00/party_config.env`;
  for (const headers of [{}, { "If-Modified-Since": "Fri, 24 Jul 2026 03:59:44 GMT" }]) {
    const response = await fetch(url, { headers });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("last-modified"), "Fri, 24 Jul 2026 03:59:44 GMT");
    const body = Buffer.from(await response.arrayBuffer());
    assert.equal(body.length, 2340);
    assert.equal(body.subarray(0, 4).toString("hex"), "cccb7351");
    assert.equal(createHash("sha256").update(body).digest("hex").toUpperCase(),
      "2FA23EB59E924F3F01D346B4AB104FCC7DE4E702325E2C7FEE76B9B99B92BB69");
  }
});
