#!/usr/bin/env node
// A controlled second party member for observing native Push2/RTC startup.
// It never prints credentials or signaling payloads and always tries to leave.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { WebSocket } from "ws";

const USAGE = [
  "Usage: node tools/native-party-probe.mjs \\",
  "  --origin https://YOUR_FREEDOM_HOST \\",
  "  --party PARTY_SESSION_UUID \\",
  "  --account DEDICATED_PROBE_ACCOUNT_ID \\",
  "  --token-file PATH_TO_BOUND_NP_TOKEN \\",
  "  [--duration-seconds 120]",
  "  [--respond-handshake 1]  (send one canonical type-2 response per type-1 request)",
  "",
  "The account must already exist on the server with its own bound NP bearer.",
  "Use a dedicated probe account. The tool joins once, observes only Push2",
  "metadata, and leaves in a finally block. It does not answer SDP or send audio.",
].join("\n");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACCOUNT = /^(?:0|[1-9][0-9]{0,19})$/;
const TOKEN = /^[A-Za-z0-9_-]{1,256}$/;
const PARAMETERS = new Set(["--origin", "--party", "--account", "--token-file",
  "--duration-seconds", "--respond-handshake"]);

function argsFrom(argv) {
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
    process.stdout.write(USAGE + "\n");
    return null;
  }
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    if (!PARAMETERS.has(key) || i + 1 >= argv.length || out[key]) {
      throw new Error("Invalid arguments. Run with --help for usage.");
    }
    out[key] = argv[i + 1];
  }
  for (const key of ["--origin", "--party", "--account", "--token-file"]) {
    if (!out[key]) throw new Error(`Missing ${key}. Run with --help for usage.`);
  }
  const origin = new URL(out["--origin"]);
  const loopbackHttp = origin.protocol === "http:" &&
    ["127.0.0.1", "[::1]"].includes(origin.hostname);
  if ((!loopbackHttp && origin.protocol !== "https:") ||
      origin.pathname !== "/" || origin.search ||
      origin.hash || origin.username || origin.password) {
    throw new Error("--origin must be an HTTPS origin (or local HTTP for tests) without a path or credentials.");
  }
  if (!UUID.test(out["--party"])) throw new Error("--party must be a UUID.");
  if (!ACCOUNT.test(out["--account"])) throw new Error("--account must be a decimal account ID.");
  const duration = Number(out["--duration-seconds"] || "120");
  if (!Number.isInteger(duration) || duration < 10 || duration > 300) {
    throw new Error("--duration-seconds must be an integer from 10 to 300.");
  }
  return {
    origin, party: out["--party"].toLowerCase(), account: out["--account"],
    tokenFile: out["--token-file"], durationMs: duration * 1000,
    respondHandshake: out["--respond-handshake"] === "1",
  };
}

function report(event, extra = {}) {
  process.stdout.write(JSON.stringify({ event, ...extra }) + "\n");
}

function waitForOpen(ws) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Push2 handshake timed out.")), 10000);
    ws.once("open", () => { clearTimeout(timeout); resolve(); });
    ws.once("unexpected-response", (_request, response) => {
      clearTimeout(timeout);
      response.resume();
      reject(new Error(`Push2 handshake returned HTTP ${response.statusCode}.`));
    });
    ws.once("error", () => {
      clearTimeout(timeout);
      reject(new Error("Push2 handshake failed."));
    });
  });
}

async function request(origin, token, pathname, method, body) {
  const response = await fetch(new URL(pathname, origin), {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });
  if (response.status !== 200) throw new Error(`${method} party route returned HTTP ${response.status}.`);
  if (method === "DELETE") return null;
  try { return await response.json(); }
  catch { throw new Error(`${method} party route returned invalid JSON.`); }
}

function writeMemberAddress(output, offset, accountId) {
  // GetMirandaMemberAddress 0x6E9B8A00: accountId, PS5 platform 5, zero reserve.
  output.writeBigUInt64LE(BigInt(accountId), offset);
  output.writeUInt32LE(5, offset + 8);
}

function buildHostReadyBody(hostAccount, clientAccount) {
  // Canonical remote constructor 0x6E9C85CE. Share-screen mode is zero.
  const body = Buffer.alloc(96);
  body.writeUInt32LE(2, 0);
  body.writeUInt32LE(1, 4); // remote message, not a local synthetic transition
  writeMemberAddress(body, 0x08, hostAccount);
  body.writeUInt32LE(5, 0x20); // per-user protocol state
  body.copy(body, 0x28, 0x08, 0x20); // repeat the host MemberAddress
  writeMemberAddress(body, 0x40, clientAccount);
  body.writeUInt32LE(2, 0x58); // mapped client state: joined/ready to stream
  body.writeUInt32LE(0, 0x5c); // SharePlay mode: shareScreen
  return body;
}

function buildHostReadyPacket(body) {
  if (body.length !== 96) throw new Error("Invalid SharePlay response body size.");
  const packet = Buffer.alloc(44 + body.length);
  packet.writeUInt32LE(1, 0);
  packet.writeUInt32LE(0, 4); // fresh sender's first per-destination sequence
  packet.writeUInt32LE(5, 8); // SharePlay host-message data type
  body.copy(packet, 0x10, 0x08, 0x20); // bot/host sender MemberAddress
  packet.writeUInt32LE(body.length, 0x28);
  body.copy(packet, 0x2c);
  return packet;
}

const answeredHandshakes = new Set();

function answerHandshake(args, token, owner, message) {
  if (message?.channel !== "miranda:12" || typeof message?.payload !== "string") return;
  const match = /^ver=1\.0, type=binary, body=([A-Za-z0-9+/=]+)$/.exec(message.payload);
  if (!match) return;
  const raw = Buffer.from(match[1], "base64");
  if (raw.length !== 140 || raw.readUInt32LE(40) !== 96) return;
  const applicationType = raw.readUInt32LE(44);
  if (applicationType !== 1 && applicationType !== 6) return;
  const application = raw.subarray(44);
  const words = [];
  for (let offset = 0; offset < application.length; offset += 4) {
    words.push(application.readUInt32LE(offset));
  }
  report("handshake_application", {
    applicationType,
    exchangeValue: application.readUInt32LE(0x24),
    finalWord: application.readUInt32LE(0x5c),
    words,
  });
  if (applicationType === 6) return; // teardown; there is no type-7 reply
  const responseBody = buildHostReadyBody(args.account, owner);
  report("handshake_response_body", { bodyBase64: responseBody.toString("base64") });
  if (!args.respondHandshake || answeredHandshakes.has(message.payload)) return;
  answeredHandshakes.add(message.payload);

  // processRequestForSessionMessage 0x6E5F6DA0: version, this sender's first
  // per-destination sequence, SharePlay data type 5, sender address, data size.
  const packet = buildHostReadyPacket(responseBody);
  const payload = `ver=1.0, type=binary, body=${packet.toString("base64")}`;
  request(args.origin, token,
    `/np/sessionManager/v2/partySessions/${args.party}/customMessage`, "POST", {
      to: [{ accountId: owner, platform: "PS5" }], channel: "miranda:12", payload,
    }).then(() => report("handshake_response_sent", { applicationType: 2 }))
    .catch(error => report("handshake_response_failed", { error: error.message }));
}

function observe(ws, args, token, owner) {
  const party = args.party;
  const counts = new Map();
  ws.on("message", (bytes, binary) => {
    if (binary) {
      report("push2_binary_frame", { bytes: bytes.length });
      return;
    }
    let packet;
    try { packet = JSON.parse(bytes.toString("utf8")); }
    catch {
      report("push2_invalid_json", { bytes: bytes.length });
      return;
    }
    const topic = typeof packet?.dataType === "string" ? packet.dataType.slice(0, 128) : "unknown";
    const sameParty = packet?.body?.data?.sessionId === party;
    counts.set(topic, (counts.get(topic) || 0) + 1);
    const message = packet?.body?.data?.customMessage;
    answerHandshake(args, token, owner, message);
    report("push2_frame", {
      topic, sameParty,
      ...(typeof message?.channel === "string" ? { signalingChannel: message.channel } : {}),
      ...(typeof message?.payload === "string" ?
        { signalingPayloadBytes: Buffer.byteLength(message.payload), signalingPayload: message.payload } : {}),
    });
  });
  return counts;
}

async function closeSocket(ws) {
  if (ws.readyState === WebSocket.CLOSED) return;
  if (ws.readyState === WebSocket.CONNECTING) {
    ws.terminate();
    return;
  }
  if (ws.readyState === WebSocket.OPEN) ws.close(1000, "probe complete");
  await Promise.race([
    new Promise(resolve => ws.once("close", resolve)),
    new Promise(resolve => setTimeout(resolve, 2000)),
  ]);
  if (ws.readyState !== WebSocket.CLOSED) ws.terminate();
}

async function main() {
  const args = argsFrom(process.argv.slice(2));
  if (!args) return;
  const token = (await readFile(args.tokenFile, "utf8")).trim();
  if (!TOKEN.test(token)) throw new Error("Token file does not contain one bound NP token.");
  const base = `/np/sessionManager/v2/partySessions/${args.party}`;
  const previous = await request(args.origin, token, base, "GET");
  const session = previous?.v2PartySessions?.[0];
  if (!session || session.sessionId !== args.party) {
    throw new Error("The requested party is not available.");
  }
  if (session.members?.some(member => String(member.accountId) === args.account)) {
    throw new Error("Probe account is already a member; refusing to take over its membership.");
  }

  const wsUrl = new URL("/np/pushNotification", args.origin);
  wsUrl.protocol = args.origin.protocol === "http:" ? "ws:" : "wss:";
  const ws = new WebSocket(wsUrl, ["np-pushpacket"], {
    headers: { Authorization: `Bearer ${token}` }, perMessageDeflate: false,
  });
  const counts = observe(ws, args, token, "1000000000000000001");
  let joined = false;
  let cleanupFailed = false;
  let shuttingDown = false;
  let stopped = false;
  let wake;
  const interrupted = new Promise(resolve => { wake = resolve; });
  const stop = reason => {
    if (stopped) return;
    stopped = true;
    report("stop", { reason });
    wake();
  };
  const onSignal = () => stop("operator");
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  ws.on("close", () => { if (joined && !shuttingDown) stop("push2_closed"); });
  ws.on("error", () => { if (joined && !shuttingDown) stop("push2_error"); });
  try {
    await waitForOpen(ws);
    report("push2_connected", { protocol: ws.protocol });
    const contextId = randomUUID();
    // A timed-out POST may still have succeeded server-side. Always attempt
    // DELETE after issuing it, including when its response is lost.
    joined = true;
    const joinedView = await request(args.origin, token, base + "/members/me", "POST", {
      members: [{
        accountId: "me", platform: "PS5", voiceChatActivated: true,
        isOnShareScreen: false, pushContexts: [{ contextId }],
      }],
    });
    const joinedSession = joinedView?.v2PartySessions?.[0];
    if (!joinedSession?.members?.some(member => String(member.accountId) === args.account)) {
      throw new Error("Join response did not contain the probe account.");
    }
    report("joined", { memberCount: joinedSession.members.length });
    if (ws.readyState !== WebSocket.OPEN) stop("push2_closed");
    const timer = setTimeout(() => stop("duration"), args.durationMs);
    try { await interrupted; }
    finally { clearTimeout(timer); }
  } finally {
    shuttingDown = true;
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    if (joined) {
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          await request(args.origin, token, base + "/members/me", "DELETE");
          report("left", { status: 200 });
          cleanupFailed = false;
          break;
        } catch {
          cleanupFailed = true;
          if (attempt < 3) await new Promise(resolve => setTimeout(resolve, 1000));
        }
      }
      if (cleanupFailed) report("leave_failed", { action: "remove probe account from party manually" });
    }
    await closeSocket(ws);
    report("summary", {
      eventCounts: Object.fromEntries(counts),
      cleanupFailed,
    });
    if (cleanupFailed) process.exitCode = 1;
  }
}

main().catch(error => {
  process.stderr.write(`Probe failed: ${error.message}\n`);
  process.exitCode = 1;
});
