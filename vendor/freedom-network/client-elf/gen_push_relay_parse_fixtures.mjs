// Exercise the C parser against the actual backend event constructor.
// This only writes local fixtures; no server or console connection is made.
import { writeFileSync } from "node:fs";
import { createPartyPush2 } from "../server/party-push2.mjs";

const local = "1000000000000000001";
const remote = "1000000000000000002";
const contextId = "00000000-0000-4000-8000-000000000001";
const session = {
  sessionId: "00000000-0000-4000-8000-000000000002",
  members: [
    { accountId: local, pushContexts: [{ contextId }] },
    { accountId: remote, voiceChatActivated: true, pushContexts: [] },
  ],
};
const names = { [local]: "ExampleOwner", [remote]: "Remote" };
const db = { prepare: () => ({ get: id => ({ onlineId: names[id] || "" }) }) };
let captured;
const relay = createPartyPush2({
  db,
  publish: (id, event) => {
    if (id === local) captured = event;
    return 1;
  },
  nextSequence: () => 1,
});
const id = "00000000-0000-4000-8000-000000000003";
for (const [noSequence, name] of [[true, "noseq"], [false, "sequenced"]]) {
  captured = undefined;
  relay.customMessageCreated(session, "rtc", "test\nline", [local], remote, noSequence);
  if (!captured) throw new Error("Backend did not create custom message event.");
  const response = `{"events":[{"id":"${id}","payload":${JSON.stringify(captured)}}],"leaseMs":10000}`;
  writeFileSync(new URL(`../build/relay_parse_${name}_fixture.json`, import.meta.url), response);
}
console.log("backend custom-message fixtures: pass");
