import { appendFileSync, readFileSync, statSync, writeFileSync, renameSync, rmSync } from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import { avatarPng } from "./avatar.mjs";
import { HttpError, json } from "./http.mjs";
import { createPartyPush2 } from "./party-push2.mjs";

const sha256 = s => crypto.createHash("sha256").update(s).digest();
// Party sessions and invitations survive restarts in party_state.json.
function loadPartyState(dataDir) {
  try {
    const f = path.join(dataDir, "party_state.json");
    const st = JSON.parse(readFileSync(f, "utf8"));
    const state = st?.sessionId ? { sessions: [st] } : st;
    const ids = new Set();
    if (!Array.isArray(state?.sessions)) throw new Error("Invalid party snapshot");
    for (const session of state.sessions) {
      if (typeof session?.sessionId !== "string" || !session.sessionId || ids.has(session.sessionId) ||
          !Array.isArray(session.members) || session.members.some(m => !m?.accountId)) {
        throw new Error("Invalid stored party");
      }
      ids.add(session.sessionId);
    }
    const { sessions, invitations = [], rtcBridgePeers = [], pushSequences = {}, voiceManaged = [] } = state;
    if (!Array.isArray(invitations) || !Array.isArray(rtcBridgePeers) ||
        !pushSequences || typeof pushSequences !== "object" || Array.isArray(pushSequences) ||
        !Array.isArray(voiceManaged) || voiceManaged.some(key =>
          typeof key !== "string" || !/^[0-9a-f-]{36}:[0-9]{1,20}$/.test(key))) {
      throw new Error("Invalid stored party data");
    }
    return { sessions, invitations, rtcBridgePeers, pushSequences, voiceManaged };
  } catch (cause) {
    if (cause.code === "ENOENT") return { sessions: [], invitations: [], rtcBridgePeers: [], pushSequences: {}, voiceManaged: [] };
    console.error("[PARTYSTATE] snapshot unavailable, party service disabled:", cause.code || cause.name);
    return { unavailable: true, sessions: [], invitations: [], rtcBridgePeers: [], pushSequences: {}, voiceManaged: [] };
  }
}
function sessionOwnerAccountId(s) {
  return (s && ((s.owner && s.owner.accountId) || (s.members && s.members[0] && s.members[0].accountId))) || null;
}

// Console-facing PSN replacement endpoints (urlconfig, telemetry, userProfile,
// ASM, OAuth, RNPS bundle proxy). Rewritten Sony hostnames on the console all
// land here via server.example.invalid, so routing is by path, not by host.

const F_HOST = process.env.FREEDOM_HOST || "server.example.invalid";
const fields = "accountId,onlineId,aboutMe,onlineStatus,playingTitleId,playingTitleName,platform,lastOnlineDate";
const now = () => new Date().toISOString();
const STALE_SOLO_MS = 12 * 60 * 60 * 1000;

export function createNpShell({ db, logDir, dataDir, trustProxy = false, publishPush2 = () => 0,
  onPartyExit = () => {}, voiceDisconnectGraceMs = 90_000 }) {
  const restored = loadPartyState(dataDir);
  let partyUnavailable = Boolean(restored.unavailable);
  let partySessions = restored.sessions;
  const sessionsById = new Map(partySessions.map(s => [s.sessionId, s]));
  let partyInvitations = restored.invitations;
  let rtcBridgePeers = restored.rtcBridgePeers;
  const pushSequences = restored.pushSequences;
  const voiceManaged = new Set(restored.voiceManaged);
  const voicePeerCounts = new Map();
  const voiceAbsenceTimers = new Map();
  const voiceKey = (sessionId, accountId) => `${sessionId}:${accountId}`;
  function expectVoicePresence(sessionId, accountId) {
    const key = voiceKey(sessionId, accountId);
    voiceManaged.add(key);
    if (!voicePeerCounts.has(key)) scheduleVoiceDeparture(key);
  }
  function voiceJoined(sessionId, accountId) {
    if (partyUnavailable || !isPartyMember(findSession(sessionId), accountId)) return false;
    const key = voiceKey(sessionId, accountId);
    if (!voiceManaged.has(key)) {
      voiceManaged.add(key);
      try { savePartyState(); }
      catch { voiceManaged.delete(key); return false; }
    }
    const timer = voiceAbsenceTimers.get(key);
    if (timer) clearTimeout(timer);
    voiceAbsenceTimers.delete(key);
    voicePeerCounts.set(key, (voicePeerCounts.get(key) || 0) + 1);
    return true;
  }
  function scheduleVoiceDeparture(key) {
    if (voiceAbsenceTimers.has(key)) return;
    const timer = setTimeout(() => {
      voiceAbsenceTimers.delete(key);
      if (voicePeerCounts.has(key) || partyUnavailable) return;
      const [sessionId, accountId] = key.split(':');
      const session = findSession(sessionId);
      const present = session && isPartyMember(session, accountId);
      if (present) {
        session.members = session.members.filter(m => String(m.accountId) !== String(accountId));
        removeEmptyParty(session);
      }
      voiceManaged.delete(key);
      try { savePartyState(); }
      catch (error) { console.error('[PARTYSTATE] voice departure save failed:', error.message); return; }
      if (present) onPartyExit(sessionId, accountId);
    }, voiceDisconnectGraceMs);
    timer.unref();
    voiceAbsenceTimers.set(key, timer);
  }
  function voiceLeft(sessionId, accountId) {
    const key = voiceKey(sessionId, accountId);
    const count = voicePeerCounts.get(key) || 0;
    if (count > 1) { voicePeerCounts.set(key, count - 1); return; }
    voicePeerCounts.delete(key);
    if (count && voiceManaged.has(key)) scheduleVoiceDeparture(key);
  }
  function close() {
    clearInterval(partyCleanup);
    for (const timer of voiceAbsenceTimers.values()) clearTimeout(timer);
    voiceAbsenceTimers.clear();
  }
  let tokenBindings = {};
  let tokenBindingsVersion = null;
  function loadTokenBindings() {
    const file = path.join(dataDir, "np_token_bindings.json");
    try {
      const stat = statSync(file);
      // Provisioning atomically replaces this file. Two replacements can have
      // the same mtime on coarse-resolution filesystems, but a replacement
      // receives a new inode. Include size/ctime for in-place operator edits.
      const version = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
      if (version !== tokenBindingsVersion) {
        const parsed = JSON.parse(readFileSync(file, "utf8"));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) ||
            !parsed.tokens || typeof parsed.tokens !== "object" || Array.isArray(parsed.tokens)) {
          throw new Error("Invalid NP token binding file.");
        }
        tokenBindings = parsed.tokens;
        tokenBindingsVersion = version;
      }
    } catch (err) {
      if (err.code === "ENOENT") {
        tokenBindings = {};
        tokenBindingsVersion = null;
      } else {
        console.error("[NP AUTH] binding file unavailable:", err.code || err.message);
      }
    }
    return tokenBindings;
  }
  function findSession(id) {
    return sessionsById.get(id) || null;
  }
  function removeEmptyParty(session) {
    if (session.members.length) return;
    sessionsById.delete(session.sessionId);
    partySessions = partySessions.filter(s => s !== session);
  }
  function isPartyMember(session, accountId) {
    return !!session && (session.members || []).some(m => String(m.accountId) === String(accountId));
  }
  function accessFor(accountId) {
    const friends = new Set(friendIds(accountId));
    const invited = new Set(partyInvitations.filter(i => i.toAccountId === accountId).map(i => i.sessionId));
    return (session, joining = false) => {
      if (!session) return false;
      if (isPartyMember(session, accountId) || invited.has(session.sessionId)) return true;
      const friend = friends.has(String(sessionOwnerAccountId(session)));
      const visible = session.visibilityType === "PUBLIC" ||
        (session.visibilityType === "FRIENDS_ONLY" && friend);
      return visible && (!joining || ["ANYONE", "PUBLIC"].includes(session.joinableUserType) ||
        (session.joinableUserType === "FRIENDS" && friend));
    };
  }
  function canDeliverPush2(accountId, event) {
    if (!event?.dataType?.startsWith("psn:sessionManager:sys:v2:ps:")) return true;
    const session = findSession(event.body?.data?.sessionId);
    const member = session?.members?.find(m => String(m.accountId) === String(accountId));
    if (!member) return false;
    if (event.dataType ===
        "psn:sessionManager:sys:v2:ps:customMessage:noSeq:created") return true;
    const contexts = new Set((member.pushContexts || []).map(item => item?.contextId));
    return Array.isArray(event.contexts) && event.contexts.length > 0 &&
      event.contexts.every(item => contexts.has(item?.contextId));
  }
  function requirePartyMember(session, accountId) {
    if (!session) throw new HttpError(404, "Session not found.");
    if (!isPartyMember(session, accountId)) throw new HttpError(403, "Not a party member.");
  }
  function partySessionView(session, accountId) {
    if (!session || isPartyMember(session, accountId)) return session;
    // Discovery still exposes the party, but its voice credentials belong
    // only to members who have joined it.
    return { ...session, bridges: [], voiceChatChannels: [] };
  }
  function invitationView(invitation) {
    const sender = db.prepare(`SELECT ${fields} FROM users WHERE accountId=?`).get(invitation.fromAccountId);
    const from = {
      accountId: invitation.fromAccountId,
      onlineId: sender?.onlineId || "",
      platform: sender?.platform === "PC" ? "PS5" : (sender?.platform || "PS5"),
    };
    return {
      invitationId: invitation.invitationId,
      invitationType: invitation.invitationType,
      sessionId: invitation.sessionId,
      partySessionId: invitation.sessionId,
      from,
      inviter: from,
      to: { accountId: invitation.toAccountId },
      createdDatetime: invitation.createdDatetime,
      receivedTimestamp: invitation.createdDatetime,
    };
  }
  function invitationList(invitations) {
    const list = invitations.map(invitationView);
    return { invitations: list, invitationsToGroups: [], totalItemCount: list.length };
  }
  function savePartyState() {
    if (partyUnavailable) throw new HttpError(503, "Party storage unavailable.");
    try {
      partyInvitations = partyInvitations.filter(i => findSession(i.sessionId));
      rtcBridgePeers = rtcBridgePeers.filter(p => {
        const session = findSession(p.sessionId);
        return session && isPartyMember(session, p.accountId) &&
          Array.isArray(session.bridges) && session.bridges.some(b => b.bridgeId === p.bridgeId);
      });
      for (const key of voiceManaged) {
        const [sessionId, accountId] = key.split(':');
        if (!isPartyMember(findSession(sessionId), accountId)) voiceManaged.delete(key);
      }
      const activeContexts = new Set(partySessions.flatMap(session =>
        session.members.flatMap(member =>
          (member.pushContexts || []).map(context => context?.contextId)
            .filter(id => typeof id === "string"))));
      for (const contextId of Object.keys(pushSequences))
        if (!activeContexts.has(contextId)) delete pushSequences[contextId];
      const file = path.join(dataDir, "party_state.json");
      const temporary = `${file}.${process.pid}.tmp`;
      try {
        writeFileSync(temporary,
          JSON.stringify({ sessions: partySessions, invitations: partyInvitations, rtcBridgePeers,
            pushSequences, voiceManaged: [...voiceManaged] }), { mode: 0o600 });
        renameSync(temporary, file);
      } catch (err) {
        rmSync(temporary, { force: true });
        throw err;
      }
    } catch (e) {
      partyUnavailable = true;
      console.error("[PARTYSTATE] save failed, party service disabled:", e.code || e.name);
      throw new HttpError(503, "Party changes could not be saved. Please retry.");
    }
  }
  function pruneStaleSoloParties() {
    if (partyUnavailable) return;
    const cutoff = Date.now() - STALE_SOLO_MS;
    const stale = partySessions.filter(session => {
      // A persisted session with no members has no owner and can never be
      // rejoined. Discard it on the next cleanup pass, including after restart.
      if (session.members.length === 0) return true;
      if (session.members.length !== 1) return false;
      const timestamp = Date.parse(session.updatedDatetime || session.createdDatetime || "");
      return Number.isFinite(timestamp) && timestamp < cutoff;
    });
    if (!stale.length) return;
    const removed = new Set(stale.map(session => session.sessionId));
    partySessions = partySessions.filter(session => !removed.has(session.sessionId));
    for (const session of stale) {
      sessionsById.delete(session.sessionId);
      for (const member of session.members) onPartyExit(session.sessionId, String(member.accountId));
    }
    savePartyState();
    console.log(`[PARTYSTATE] expired ${stale.length} empty or inactive solo session(s)`);
  }
  const partyCleanup = setInterval(() => {
    try { pruneStaleSoloParties(); }
    catch (error) { console.error('[PARTYSTATE] cleanup failed:', error.message); }
  }, 60_000).unref();
  // A restart drops live sockets. All persisted members must reconnect, even
  // those whose party was created before their first voice socket opened.
  for (const session of partySessions)
    for (const member of session.members)
      expectVoicePresence(session.sessionId, String(member.accountId));
  function partyJsonBody(req) {
    if (req._body.length > 16 * 1024) throw new HttpError(413, "Party request too large.");
    try {
      const body = JSON.parse(req._body || "{}");
      if (body && typeof body === "object" && !Array.isArray(body)) return body;
    } catch {}
    throw new HttpError(400, "Expected a JSON object.");
  }
  function partyObject(value, label) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new HttpError(400, `Invalid ${label}.`);
    }
    return value;
  }
  function partyString(value, label, max = 256) {
    if (typeof value !== "string" || !value || Buffer.byteLength(value) > max || /[\x00-\x1f\x7f]/.test(value)) {
      throw new HttpError(400, `Invalid ${label}.`);
    }
    return value;
  }
  function partyArray(session, field) {
    if (!Array.isArray(session[field])) session[field] = [];
    return session[field];
  }
  function touchParty(session) {
    session.updatedDatetime = now();
    savePartyState();
  }
  const partyPush2 = createPartyPush2({
    db, publish: publishPush2, saveSequences: savePartyState,
    nextSequence(contextId) {
      const previous = Number.isSafeInteger(pushSequences[contextId]) ? pushSequences[contextId] : 0;
      pushSequences[contextId] = previous + 1;
      return pushSequences[contextId];
    },
  });

  // Load the real urlconfig manifest and build an epkg-name -> upstream host map.
  let manifest = null;
  let bundleHosts = new Map();
  try {
    manifest = JSON.parse(readFileSync(path.join(dataDir, "urlconfig_manifest.json"), "utf8"));
    const stack = [manifest];
    while (stack.length) {
      const v = stack.pop();
      if (typeof v === "string") {
        const m = /^https:\/\/([^/]+)\/.*\/([^/?]+\.epkg)(\?|$)/.exec(v);
        if (m) bundleHosts.set(m[2], m[1]);
      } else if (v && typeof v === "object") {
        for (const x of Object.values(v)) stack.push(x);
      }
    }
    bundleHosts.set("crl.dat", "ppr-crl.rnps.dl.playstation.net");
  } catch (err) {
    console.error("urlconfig manifest not loaded:", err.code || err.message);
  }

  if (partySessions.length || partyInvitations.length) {
    console.log(`[PARTYSTATE] restored ${partySessions.length} session(s), ${partyInvitations.length} invitation(s)`);
  }

  function npLog(entry) {
    try {
      appendFileSync(path.join(logDir, "np_requests.jsonl"), JSON.stringify(entry) + "\n");
    } catch {}
  }

  // Hot-swap party behavior without restarting the server (console keep-alive
  // connections die on restart). Edit /opt/freedom/data/party_mode.json and the
  // next request picks it up. Shape: { "status": 200, "wrap": true, "version": N }
  let partyMode = { status: 200, wrap: true, version: 0 };
  let partyModeLoaded = 0;
  function loadPartyMode() {
    try {
      const st = statSync(path.join(dataDir, "party_mode.json"));
      if (st.mtimeMs !== partyModeLoaded) {
        partyModeLoaded = st.mtimeMs;
        partyMode = JSON.parse(readFileSync(path.join(dataDir, "party_mode.json"), "utf8"));
      }
    } catch {}
    return partyMode;
  }

  function normalize(pathname) {
    let p = pathname.replace(/^\/e\/[^/]+/, "");
    if (/^\/(np|sp-int|prod-qa)\//.test(p)) p = p.replace(/^\/(np|sp-int|prod-qa)\//, "/api/");
    // The generic SDK uses the sessionManager service selector even for its
    // v1 sessions/playerSessions endpoints. The handlers below share a short
    // /api/v1 alias; preserve the full wire path separately in request logs.
    p = p.replace(/^\/api\/sessionManager(?=\/v1\/(?:sessions|playerSessions)(?:\/|$))/, "/api");
    return p;
  }

  function resolveUser(req) {
    void trustProxy;
    // x-freedom-account-id is public client input, not proof of identity.
    // New consoles carry an account-specific random token provisioned in
    // account.cfg; only its SHA-256 digest is stored on the server.
    const authorization = req.headers.authorization || "";
    if (authorization && authorization.trim().toLowerCase() !== "bearer") {
      const token = /^Bearer ([A-Za-z0-9_-]{1,256})$/i.exec(authorization)?.[1];
      if (!token) throw new HttpError(401, "Invalid NP token.");
      const digest = crypto.createHash("sha256").update(token).digest("hex");
      const accountId = loadTokenBindings()[digest];
      if (accountId) {
        const u = db.prepare("SELECT " + fields + " FROM users WHERE accountId=?").get(accountId);
        if (!u) throw new HttpError(401, "NP token account not found.");
        req._npAuthMode = "bound";
        return u;
      }
      // Existing one-console payloads use these shared tokens. They retain
      // the original account-1 fallback until each console is provisioned.
      if (!["freedom_vsh_tok", "freedom_bc_tok", "freedom_ttl_tok"].includes(token)) {
        throw new HttpError(401, "Unknown NP token.");
      }
      req._npAuthMode = "legacy";
    }
    if (!req._npAuthMode) req._npAuthMode = "fallback";
    return db.prepare("SELECT " + fields + " FROM users WHERE accountId='1000000000000000001'").get();
  }

  function formatProfile(u) {
    const avatarUrl = `https://${F_HOST}/api/userProfile/v1/avatars/${u.accountId}.png`;
    return {
      onlineId: u.onlineId,
      accountId: u.accountId,
      aboutMe: u.aboutMe || "",
      languages: ["en-US"],
      isPlus: true,
      isOfficiallyVerified: false,
      isMe: false,
      avatars: ["s", "m", "l", "xl"].map(size => ({ size, url: avatarUrl })),
    };
  }

  function formatBasicPresence(u) {
    const gameInfo = u.playingTitleId
      ? [{ npTitleId: u.playingTitleId, titleName: u.playingTitleName || u.playingTitleId, format: "PS5", launchPlatform: "PS5" }]
      : [];
    return {
      accountId: u.accountId,
      availability: u.onlineStatus === "offline" ? "unavailable" : "availableToPlay",
      primaryPlatformInfo: {
        onlineStatus: u.onlineStatus || "online",
        platform: u.platform === "PC" ? "PS5" : u.platform,
        lastOnlineDate: u.lastOnlineDate || now(),
      },
      gameTitleInfoList: gameInfo,
    };
  }

  function friendIds(id) {
    return db.prepare(
      "SELECT CASE WHEN sender=? THEN recipient ELSE sender END AS id FROM relationships WHERE accepted=1 AND (sender=? OR recipient=?)"
    ).all(id, id, id).map(r => r.id);
  }

  async function readBody(req) {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    return Buffer.concat(chunks).toString("utf8");
  }

  function serveManifest(res) {
    if (!manifest) throw new HttpError(404, "No urlconfig manifest.");
    // Point every rnps/crl host at our single domain, preserving the subdomain
    // label as a path segment so the bundle proxy can map it back upstream.
    const out = JSON.stringify(manifest)
      .replace(/https:\/\/([a-z0-9-]+)\.rnps\.dl\.playstation\.net/g, `https://${F_HOST}/rnps/$1`);
    res.writeHead(200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(out) });
    res.end(out);
  }

  async function proxyBundle(req, res, label, upstreamPath) {
    // Local cache first: VPS cannot TLS-verify Sony's CDN chain
    // (SELF_SIGNED_CERT_IN_CHAIN), so upstream fetch fails with 500.
    // Manifest URLs carry an /rnps/<host> prefix, while the cache is keyed by
    // the original upstream path. Keep cache names to a single safe basename.
    const cachePath = upstreamPath.split("?", 1)[0];
    const cacheMatch = cachePath.match(/^\/bundles\/([A-Za-z0-9][A-Za-z0-9._-]*)\/([A-Za-z0-9][A-Za-z0-9._-]*\.(?:epkg|dat))$/);
    if (cacheMatch) {
      try {
        const file = path.join(dataDir, "bundles", cacheMatch[1], cacheMatch[2]);
        const st = statSync(file);
        const body = readFileSync(file);
        console.log(`[BUNDLE] serving cached ${cachePath} (${st.size}B)`);
        res.writeHead(200, { "content-type": "application/octet-stream", "content-length": body.length });
        return res.end(body);
      } catch {}
    }
    const host = `${label}.rnps.dl.playstation.net`;
    const upstream = `https://${host}${upstreamPath}`;
    const r = await fetch(upstream, { headers: { "user-agent": "Libhttp/1.0 (PS5)" } });
    const headers = { "content-type": r.headers.get("content-type") || "application/octet-stream" };
    const len = r.headers.get("content-length");
    if (len) headers["content-length"] = len;
    res.writeHead(r.status, headers);
    if (req.method === "HEAD" || r.body === null) return r.body === null ? res.end() : undefined;
    const reader = r.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!res.write(value)) await new Promise(resolve => res.once("drain", resolve));
    }
    res.end();
  }

  async function handle(req, res, pathname, url) {
    const host = req.headers["x-forwarded-host"] || req.headers["host"] || "";
    const me = resolveUser(req);
    const np = normalize(pathname);
    // libSceNpWebApi2's service URL template places rtcBridge between the
    // environment and /v1. Keep the wire path for logging, but route its
    // bridge resources through the same implementation as the short alias.
    const rtcBridgePath = np.replace(/^\/api\/rtcBridge(?=\/v1\/bridges(?:\/|$))/, "/api");
    const queryStart = url.indexOf("?");
    const query = queryStart === -1 ? "" : url.slice(queryStart + 1);

    // A shared legacy token or the account-1 fallback cannot identify which
    // console owns a party. Require a provisioned per-console bearer token for
    // every native sessionManager route and its v1 sessions mirror.
    const nativeRtcBridge = /^\/(?:api\/)?v1\/bridges(?:\/|$)/.test(rtcBridgePath);
    const rtcSignalingCandidate = /\/(offer|answer|msids)$/.test(np) || /rtc_bridge|rtcBridge/.test(np);
    const nativeCloudPath = /^\/api\/(?:saveDataWebApi2\/)?v1\/users\/me\/apps(?:\/|$)/.test(np);
    const customMessagePath = /^\/api\/sessionManager\/v2\/partySessions\/[^/]+\/customMessage$/.test(np);
    const sensitiveSessionPayload = /\/(?:binaryMessages|customMessage|pushContexts|voiceChatChannels)(?:\/|$)/.test(np);
    const bridgeCapabilityBody = /^\/api\/sessionManager\/v2\/partySessions\/[^/]+\/bridges(?:\/|$)/.test(np) ||
      /^\/(?:api\/)?v1\/sessions\/signalingSessions\/[^/]+\/bridge$/.test(np);
    if ((np.startsWith("/api/sessionManager/") || /^\/(?:api\/)?v1\/(?:sessions|playerSessions)(?:\/|$)/.test(np) ||
         nativeRtcBridge || rtcSignalingCandidate) &&
        req._npAuthMode !== "bound") {
      npLog({ ts: now(), method: req.method, np, authMode: req._npAuthMode, denied: 401 });
      throw new HttpError(401, "Console sign-in required for party sessions.");
    }
    if (nativeCloudPath && req._npAuthMode !== "bound")
      throw new HttpError(401, "Console sign-in required for cloud saves.");
    if (nativeCloudPath && req.method !== "GET" && req.method !== "HEAD") {
      npLog({ ts: now(), method: req.method, np,
        note: "native save write awaits title transaction", bodyBytes: req.headers["content-length"] });
      throw new HttpError(501, "Native cloud-save upload is not ready.");
    }

    // Platform auth contains binary device data. Analytics queries can also
    // contain persistent device identifiers and account screen details.
    const privateRequest = /\/(?:csla|oauth|oauth2|telemetry|bclog|b\/ss|v1\/events)(?:\/|$)/i.test(np);
    const omitPayload = privateRequest || nativeRtcBridge || rtcSignalingCandidate ||
      bridgeCapabilityBody || sensitiveSessionPayload;
    if (req.headers["content-length"]) req._body = await readBody(req);
    npLog({
      ts: now(), method: req.method, host, path: pathname, np,
      query: omitPayload ? undefined : query,
      authMode: req._npAuthMode,
      ua: req.headers["user-agent"]?.slice(0, 80),
      body: omitPayload ? undefined : req._body?.slice(0, 8192),
    });
    if (req._body === undefined) req._body = "";
    res.on("finish", () => npLog({ ts: now(), resp: res.statusCode, np }));

    // urlconfig manifest
    if (np === "/manifest" || /^\/ps5\/[\d.]+\/manifest$/.test(np)) return serveManifest(res);

    // Public profile images stay on the NP service; /freedom/ is routed to the
    // separate web companion service on the live host.
    const avatarMatch = np.match(/^\/api\/userProfile\/v1\/avatars\/([^/]+)$/);
    if (avatarMatch) {
      if (req.method !== "GET" && req.method !== "HEAD") throw new HttpError(405, "Method not allowed.");
      const id = /^(\d{1,20})\.png$/.exec(avatarMatch[1])?.[1];
      if (!id || !db.prepare("SELECT 1 FROM users WHERE accountId=?").get(id)) {
        throw new HttpError(404, "No such avatar.");
      }
      const image = avatarPng(dataDir, id);
      res.writeHead(200, { "Content-Type": "image/png", "Content-Length": image.length });
      return res.end(req.method === "HEAD" ? undefined : image);
    }

    // RNPS bundle + CRL proxy (label tells us which upstream subdomain)
    let m = np.match(/^\/rnps\/([a-z0-9-]+)(\/.*)$/);
    if (m) return proxyBundle(req, res, m[1], m[2] + (query ? `?${query}` : ""));
    m = np.match(/^\/bundles\/([^/]+)\/(.+?\.(?:epkg|dat))$/);
    if (m) {
      const label = bundleHosts.get(m[2])?.split(".")[0];
      return proxyBundle(req, res, label || m[2].replace(/^rnps-/, "").replace(/\.(epkg|dat)$/, ""), req.url);
    }

    // Telemetry + analytics: accept and drop.
    if (np.startsWith("/api/telemetry/") || np.startsWith("/telemetry/")) {
      // /api/telemetry/v1/hasher/hash echoes hashed account ids.
      if (np.includes("/hasher/hash")) {
        const ids = JSON.parse(req._body || "[]");
        return json(res, 200, ids.map(id => Buffer.from(sha256(id + ":freedom")).toString("base64url")));
      }
      return json(res, 200, {});
    }
    if (np.startsWith("/b/ss/")) {
      const pixel = Buffer.from("R0lGODlhAQABAIAAAP///wAAACwAAAAAAQABAAACAUwAOw==", "base64");
      res.writeHead(200, { "Content-Type": "image/gif", "Content-Length": pixel.length });
      return res.end(pixel);
    }
    if (np.startsWith("/asm/")) {
      m = np.match(/^\/asm\/v\d+\/apps\/([^/]+)\/baseUrls\/([^/]+)$/);
      if (m) return json(res, 200, { url: `https://${F_HOST}/api/${m[2]}` });
      m = np.match(/^\/asm\/v\d+\/apps\/([^/]+)\/npTitleToken$/);
      if (m) return json(res, 200, { npTitleToken: `freedom-title-tok-${m[1]}`, expiresIn: 86400 });
    }
    if (np.includes("/oauth/token")) {
      if (!me || req._npAuthMode !== "bound") throw new HttpError(401, "Console sign-in required.");
      return json(res, 200, {
        access_token: `freedom-vsh-tok-${me.accountId}`, token_type: "bearer",
        expires_in: 86400, scope: "psn:game psn:clientapp",
        refresh_token: `freedom-refresh-${me.accountId}`, refresh_token_expires_in: 2592000,
      });
    }

    // The built-in player picker uses universal search, not the friends list.
    if (np === "/api/search/v1/universalSearch" && req.method === "POST") {
      if (!me || req._npAuthMode !== "bound") throw new HttpError(401, "Console sign-in required.");
      let body;
      try { body = JSON.parse(req._body || "{}"); }
      catch { throw new HttpError(400, "Invalid search request."); }
      const term = body?.searchTerm;
      if (typeof term !== "string" || term.length > 64 || !Array.isArray(body.domainRequests) ||
          body.domainRequests.length < 1 || body.domainRequests.length > 4) {
        throw new HttpError(400, "Invalid search request.");
      }
      const wanted = term.trim();
      const escaped = wanted.replace(/[\\%_]/g, "\\$&");
      const domains = body.domainRequests.map(request => {
        if (request?.domain !== "SocialAllAccounts") {
          return { domain: request?.domain || "", results: [], totalResultCount: 0, next: "" };
        }
        const pageSize = Math.min(50, Math.max(1, Number(request.pagination?.pageSize) || 20));
        const offset = Math.min(1000, Math.max(0, Number(request.pagination?.cursor) || 0));
        const count = wanted ? db.prepare(
          "SELECT COUNT(*) AS n FROM users WHERE accountId!=? AND onlineId LIKE ? ESCAPE '\\' COLLATE NOCASE"
        ).get(me.accountId, `%${escaped}%`).n : 0;
        const rows = wanted ? db.prepare(
          "SELECT " + fields + " FROM users WHERE accountId!=? AND onlineId LIKE ? ESCAPE '\\' COLLATE NOCASE " +
          "ORDER BY CASE WHEN onlineId=? COLLATE NOCASE THEN 0 WHEN onlineId LIKE ? ESCAPE '\\' COLLATE NOCASE THEN 1 ELSE 2 END, onlineId COLLATE NOCASE LIMIT ? OFFSET ?"
        ).all(me.accountId, `%${escaped}%`, wanted, `${escaped}%`, pageSize + 1, offset) : [];
        const hasMore = rows.length > pageSize;
        const results = rows.slice(0, pageSize).map(user => ({
          id: user.accountId,
          socialMetadata: {
            accountId: user.accountId,
            onlineId: user.onlineId,
            avatarUrl: `https://${F_HOST}/api/userProfile/v1/avatars/${user.accountId}.png`,
            isPlus: true,
          },
        }));
        return { domain: request.domain, results, totalResultCount: count, next: hasMore ? String(offset + pageSize) : "" };
      });
      return json(res, 200, { prefix: wanted, suggestions: [], fallbackQueried: false, domainResponses: domains });
    }

    // userProfile v1
    if (np === "/api/userProfile/v1/internal/users/me/profile") {
      const prof = formatProfile(me);
      prof.isMe = true;
      return json(res, 200, prof);
    }
    m = np.match(/^\/api\/userProfile\/v1\/internal\/users\/(\d+)\/profile$/);
    if (m) {
      const u = db.prepare(`SELECT ${fields} FROM users WHERE accountId=?`).get(m[1]);
      if (!u) throw new HttpError(404, "No such user.");
      return json(res, 200, formatProfile(u));
    }
    // The RNPS Friends UI requests individual profiles, not the batch map.
    m = np.match(/^\/api\/userProfile\/v1\/internal\/users\/(me|\d+)\/profiles$/);
    if (m) {
      const id = m[1] === "me" ? me.accountId : m[1];
      const u = db.prepare(`SELECT ${fields} FROM users WHERE accountId=?`).get(id);
      if (!u) throw new HttpError(404, "No such user.");
      const profile = formatProfile(u);
      profile.isMe = String(id) === String(me.accountId);
      return json(res, 200, profile);
    }
    if (np === "/api/userProfile/v1/internal/users/profiles") {
      const params = new URLSearchParams(query);
      const ids = (params.get("accountIds") || "").split(",").filter(Boolean);
      // Real API returns a MAP keyed by accountId (psn-api ProfileFromAccountIdResponse);
      // unknown ids are omitted.
      const profiles = {};
      for (const id of ids) {
        const u = db.prepare(`SELECT ${fields} FROM users WHERE accountId=?`).get(id);
        if (u) profiles[id] = formatProfile(u);
      }
      return json(res, 200, profiles);
    }
    // v2 path observed in the PS5 Friends applet; use the v1 friends envelope
    // as the best available shape reference until a v2 response is captured.
    // Also support the documented non-internal /users/.../friends variant.
    m = np.match(/^\/api\/userProfile\/v(?:1|2)\/(?:internal\/)?users\/(?:me|(\d+)|local_\d+)\/friends$/);
    if (m) {
      const id = m[1] || me.accountId;
      // Real API returns ONLY accountId strings here (GetUserFriendsAccountIdsResponse);
      // the console fans out to /profiles and /basicPresences for details.
      const friends = friendIds(id);
      return json(res, 200, { friends, totalItemCount: friends.length });
    }
    m = np.match(/^\/api\/userProfile\/v1\/internal\/users\/(?:me|(\d+))\/basicPresences$/);
    if (m) {
      const id = m[1] || me.accountId;
      // Real API returns a MAP keyed by accountId, each value {basicPresence:{...}}.
      const out = {};
      for (const fid of friendIds(id)) {
        const u = db.prepare(`SELECT ${fields} FROM users WHERE accountId=?`).get(fid);
        if (u) out[fid] = { basicPresence: formatBasicPresence(u) };
      }
      return json(res, 200, out);
    }
    if (np === "/api/userProfile/v1/internal/users/basicPresences") {
      const params = new URLSearchParams(query);
      const ids = (params.get("accountIds") || "").split(",").filter(Boolean);
      // Map keyed by accountId; unknown ids omitted.
      const out = {};
      for (const id of ids) {
        const u = db.prepare(`SELECT ${fields} FROM users WHERE accountId=?`).get(id);
        if (u) out[id] = { basicPresence: formatBasicPresence(u) };
      }
      return json(res, 200, out);
    }
    // Single-user v2 presence has a basicPresence wrapper, not an ID map.
    m = np.match(/^\/api\/userProfile\/v2\/internal\/users\/(me|\d+)\/basicPresences$/);
    if (m) {
      const id = m[1] === "me" ? me.accountId : m[1];
      const u = db.prepare(`SELECT ${fields} FROM users WHERE accountId=?`).get(id);
      if (!u) throw new HttpError(404, "No such user.");
      return json(res, 200, { basicPresence: formatBasicPresence(u) });
    }
    m = np.match(/^\/api\/userProfile\/v1\/internal\/users\/me\/friends\/(\d+)\/summary$/);
    if (m) {
      const id = m[1];
      const u = db.prepare(`SELECT ${fields} FROM users WHERE accountId=?`).get(id);
      if (!u) throw new HttpError(404, "No such user.");
      const mine = new Set(friendIds(me.accountId));
      const theirs = friendIds(id);
      return json(res, 200, {
        friendRelation: mine.has(id) ? "friend" : "no",
        personalDetailSharing: "none",
        friendsCount: theirs.length,
        mutualFriendsCount: theirs.filter(fid => mine.has(fid)).length,
      });
    }
    if (/^\/api\/userProfile\/v1\/internal\/users\/(?:me|\d+)\/blocks$/.test(np)) {
      return json(res, 200, { blockList: [], totalItemCount: 0 });
    }
    if (/receivedRequests$/.test(np)) return json(res, 200, { receivedRequests: [], totalItemCount: 0 });
    if (/sentRequests$/.test(np)) return json(res, 200, { sentRequests: [], totalItemCount: 0 });

    // The PS5 save module parses "authorization" as a JSON boolean for its
    // cloud-save feature check. Only a linked Freedom console may use it.
    if (np === "/api/subscriptions/v2/users/me/premium" &&
        req.method === "GET" && new URLSearchParams(query).get("feature") === "cloudsavedata") {
      if (req._npAuthMode !== "bound") throw new HttpError(401, "Console sign-in required.");
      return json(res, 200, { authorization: true });
    }

    // FW 13.60 SaveDataWebApi2 explicitly treats 404 from the app list as an
    // empty cloud account. Avoid the generic 200 {} fallback, which its JSON
    // model parser does not recognize. A populated response needs a wire test.
    if (/^\/api\/(?:saveDataWebApi2\/)?v1\/users\/me\/apps$/.test(np) &&
        req.method === "GET") {
      throw new HttpError(404, "No cloud saves yet.");
    }
    if (nativeCloudPath && req.method === "GET")
      throw new HttpError(404, "Cloud save not found.");

    // NP subscriptions v2 (heavy retry loop until the shape is accepted)
    if (/\/subscriptions\/v2\/users\/me\/services\/pssubscriptions$/.test(np)) {
      return json(res, 200, { services: [] });
    }

    // universalDataSystem serverAddress — object form with status:0 (feature online).
    if (/\/universalDataSystem\/v1\/serverAddress$/.test(np)) {
      return json(res, 200, {
        serverAddress: {
          serverUrl: `https://${F_HOST}`,
          serverName: "freedom",
          hostName: F_HOST,
          port: 443,
          path: "/",
          status: 0,
        },
      });
    }

    // user notifications / settings / gamelist / rights / connectAccount
    if (/\/userNotificationManager\/v1\/users\/me\/notifications$/.test(np)) {
      return json(res, 200, { notifications: [], totalItemCount: 0, nextOffset: null, previousOffset: null });
    }
    if (/\/settings\/v2\/users\/me\/settings$/.test(np)) return json(res, 200, { settings: [], totalItemCount: 0 });
    if (/\/gamelist\/v2\/users\/me\/titles$/.test(np)) {
      return json(res, 200, { titles: [], totalItemCount: 0, nextOffset: null, previousOffset: null });
    }
    if (/\/entitlement\/v2\/users\/me\/internal\/entitlements$/.test(np)) {
      return json(res, 200, { entitlements: [], totalResults: 0, offset: 0, limit: 500 });
    }
    if (/\/saveDataCloudOrganizer\/v1\/users\/me\/investigation\/apps$/.test(np)) {
      if (req._npAuthMode !== "bound") throw new HttpError(401, "Console sign-in required.");
      return json(res, 200, {
        maxDataSize: 1024 ** 3,
        totalDataSize: 0,
        apps: [], totalItemCount: 0,
      });
    }
    // FW 13.60 NpCloudSave's parser requires a boolean migrationEligible.
    // There is no legacy migration in a new Freedom cloud account.
    if (np === "/api/saveDataCloudOrganizer/v1/users/me/migration/eligibility" &&
        req.method === "GET") {
      if (req._npAuthMode !== "bound") throw new HttpError(401, "Console sign-in required.");
      return json(res, 200, { migrationEligible: false });
    }
    if (/\/csla\/v10\/console\/consoleToken$/.test(np)) {
      const tok = crypto.randomBytes(16).toString("hex");
      const body = JSON.stringify({
        consoleToken: tok, token: tok,
        hostName: F_HOST, port: 443,
        expiryDatetime: new Date(Date.now() + 3600e3).toISOString(),
        expiration: new Date(Date.now() + 3600e3).toISOString(),
      });
      // PFAuthClient reports this MIME value with a charset as unexpected;
      // whether this endpoint caused that error remains unverified.
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
      return res.end(body);
    }
    if (/\/connectAccount\/v2\/users\/me\/partners\/discord\/link$/.test(np)) {
      return json(res, 200, { partner: "discord", linked: false, partnerUserId: null, linkedDate: null });
    }
    if (/\/rights\/v1\/accounts\/me\/devices\/activationStatus$/.test(np)) {
      return json(res, 200, {
        activationStatus: {
          primaryDeviceAccountId: me.accountId,
          isPrimary: true,
          deviceType: "PS5",
          activated: true,
          activationDate: "2026-12-06T21:40:00.000Z",
        },
      });
    }
    if (/\/connectAccount\/v2\/countryConfig\//.test(np)) return json(res, 200, { country: "us", language: "en" });
    if (/\/gamingLoungeGroups\/v1\/members\/me\/groups$/.test(np)) {
      return json(res, 200, { groups: [], totalItemCount: 0 });
    }
    if (/\/communicationRestrictionStatus\/v3\/users\/(?:me|\d+|local_\d+)\/communication\/restriction\/status$/.test(np)) {
      // Game-accepted all-unrestricted shape (anyplaynet/AnyPS5-verified).
      return json(res, 200, {
        restrictionStatus: {
          voiceChat: false, textChat: false, userGeneratedContent: false,
          broadcasting: false, communication: false,
        },
        isRestricted: false,
      });
    }
    if (np === "/netstart/icst" || /^\/qgve\/p\/qgve_\d+$/.test(np)) {
      res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": 0 });
      return res.end();
    }

    if (partyUnavailable && (/\/partySessions(?:Invitations)?(?:\/|$)/.test(np) || nativeRtcBridge || customMessagePath)) {
      throw new HttpError(503, "Party storage unavailable.");
    }
    if (/\/partySessions(?:Invitations)?(?:\/|$)/.test(np)) pruneStaleSoloParties();
    const visibleParties = () => {
      const allowed = accessFor(me.accountId);
      return partySessions.filter(s => allowed(s)).map(s => partySessionView(s, me.accountId));
    };
    // Apply the same visibility policy to direct and mirrored discovery.
    const lookup = np.match(/^\/(?:api\/)?(?:sessionManager\/v2|v1\/sessions)\/partySessions\/([0-9a-f-]+)(?:\/members(?:\/[^/]+)?)?$/);
    if (lookup && req.method === "GET" && !accessFor(me.accountId)(findSession(lookup[1]))) {
      throw new HttpError(404, "Session not found.");
    }
    // sessionManager party state: the PS5 fetches during party operations,
    // but an idle party screen does not continuously poll for changes.
    // POST creates a party session; we materialize it and echo the created object.
    if (np === "/api/sessionManager/v2/partySessions" && req.method === "POST") {
      const reqObj = partyJsonBody(req);
      const sIn = partyObject(reqObj.v2PartySessions?.[0], "party");
      if (sIn.maxMembers !== undefined && (!Number.isInteger(sIn.maxMembers) ||
          sIn.maxMembers < 1 || sIn.maxMembers > 16)) throw new HttpError(400, "Invalid party capacity.");
      if (!Array.isArray(sIn.members) || sIn.members.length !== 1 || sIn.members.some(m =>
        m?.accountId !== "me" && String(m?.accountId) !== String(me.accountId))) {
        throw new HttpError(403, "A party can only be created for the signed-in member.");
      }
      const now = new Date().toISOString().replace(/\.\d+Z$/, "Z");
      const mode = loadPartyMode();
      const session = {
        sessionId: crypto.randomUUID(),
        sessionType: sIn.sessionType || "ROOM",
        maxMembers: sIn.maxMembers || 16,
        joinableUserType: sIn.joinableUserType || "FRIENDS",
        visibilityType: sIn.visibilityType || "FRIENDS_ONLY",
        sessionName: sIn.sessionName || "",
        createdDatetime: now,
        updatedDatetime: now,
        // ParseBridgesData (dump 99363b34 FUN_6e6932a0): daemon GetAt("bridges")
        // then parses each element needing bridgeId/bridgeToken/bridgeEtag.
        // Empty array = zero iterations, no type violations; MISSING key risks
        // the fatal "%s field isn't found" path.
        bridges: [],
        // Same parser: ParseVoiceChatChannelsData(voiceChatChannelsArray, ...)
        // needs each element to carry voiceChatChannelId; empty is safe.
        voiceChatChannels: [],
        // EXACT lean echo of the request member — the shape that WORKED at
        // 02:47Z. Don't add fields without console-verify: the daemon member
        // parser rejects wrong-typed leaves with 0x80553719 (e.g. null
        // customData1 where the request omitted it).
        members: (sIn.members || []).map(m => {
          const out = { ...m };
          if (out.accountId === "me") out.accountId = me.accountId;
          if (out.platform === "me") out.platform = "PS5";
          return out;
        }),
      };
      // A console that crashed while alone in a party can still have its old
      // session in our persisted state after it starts a new one. Returning
      // both sessions in the immediate list fetch caused the observed native
      // create flow to leave the new session. Replace only solo sessions
      // owned by this account; preserve rooms with other members.
      partySessions = partySessions.filter(existing => {
        const members = Array.isArray(existing?.members) ? existing.members : [];
        const replace = members.length === 1 &&
          String(sessionOwnerAccountId(existing)) === String(me.accountId) &&
          String(members[0].accountId) === String(me.accountId);
        if (replace) {
          sessionsById.delete(existing.sessionId);
          onPartyExit(existing.sessionId, me.accountId);
        }
        return !replace;
      });
      partySessions.push(session);
      sessionsById.set(session.sessionId, session);
      expectVoicePresence(session.sessionId, String(me.accountId));
      savePartyState(dataDir);
      // Daemon ground truth (dump 4bcaff4b/064): Bridge::FromJson does
      // GetAt("v2PartySessions") and requires an ARRAY under that key.
      const body = mode.wrap === false ? session : { v2PartySessions: [session] };
      return json(res, mode.status || 200, body);
    }
    if (/^\/api\/sessionManager\/v2\/partySessions\/[0-9a-f-]+\/members\/me$/.test(np) && req.method === "DELETE") {
      const id = np.split("/")[5];
      const s = findSession(id);
      if (s) {
        s.members = (s.members || []).filter(m => String(m.accountId) !== String(me.accountId));
        onPartyExit(id, me.accountId);
        removeEmptyParty(s);
        savePartyState(dataDir);
      }
      return json(res, 200, {});
    }
    // JOIN: the daemon uses both /members and /members/me. A reconnect may
    // already be listed in persisted state; replace that member's current
    // push context instead of returning an empty success response.
    // Consistent wrapped-session shape (same as create); body logged for RE.
    // PATCH members/me — worked at 02:48Z with plain 200 {}; keep that shape.
    if (/^\/api\/sessionManager\/v2\/partySessions\/[0-9a-f-]+\/members\/me$/.test(np) && req.method === "PATCH") {
      requirePartyMember(findSession(np.split("/")[5]), me.accountId);
      return json(res, 200, {});
    }
    if (/^\/api\/sessionManager\/v2\/partySessions\/[0-9a-f-]+\/members(?:\/me)?$/.test(np) && req.method === "POST") {
      const id = np.split("/")[5];
      const target = findSession(id);
      if (target) {
        if (!accessFor(me.accountId)(target, true)) throw new HttpError(403, "Party invitation required.");
        const reqObj = partyJsonBody(req);
        const mIn = reqObj.v2PartySessions?.[0] ?? reqObj;
        const m = partyObject(mIn.members?.[0] ?? mIn, "member");
        if (!Object.keys(m).length || (mIn.members !== undefined &&
            (!Array.isArray(mIn.members) || mIn.members.length !== 1))) throw new HttpError(400, "Invalid member.");
        m.accountId = me.accountId;
        if (m.platform === "me" || !m.platform) m.platform = "PS5";
        const existingIndex = target.members.findIndex(member => String(member.accountId) === String(me.accountId));
        if (existingIndex < 0) {
          if (target.members.length >= Math.min(target.maxMembers || 16, 16)) throw new HttpError(409, "Party is full.");
          target.members.push(m);
          expectVoicePresence(target.sessionId, String(me.accountId));
          partyInvitations = partyInvitations.filter(i =>
            i.sessionId !== target.sessionId || i.toAccountId !== String(me.accountId));
          savePartyState(dataDir);
          partyPush2.membersCreated(target, m, target.members.map(member => member.accountId));
        } else {
          target.members[existingIndex] = { ...target.members[existingIndex], ...m };
          expectVoicePresence(target.sessionId, String(me.accountId));
          target.updatedDatetime = new Date().toISOString().replace(/\.\d+Z$/, "Z");
          savePartyState(dataDir);
        }
      }
      const jmode = loadPartyMode();
      if (!target) return json(res, 404, { error: { code: 4_080_000, message: "Session not found" } });
      return json(res, jmode.status || 200, jmode.wrap === false ? target : { v2PartySessions: [target] });
    }
    // GET /{id}/members — ParseMembersArray expects an ARRAY under a key.
    if (/^\/api\/sessionManager\/v2\/partySessions\/[0-9a-f-]+\/members$/.test(np) && req.method === "GET") {
      const id = np.split("/")[5];
      const s = findSession(id);
      const list = s ? (s.members || []) : [];
      return json(res, 200, { members: list, totalItemCount: list.length });
    }
    // Individual member ops: partySessions/%s/members/%s (dump URL template).
    // GET = member lookup, DELETE = kick/remove, PATCH = member update.
    if (/^\/api\/sessionManager\/v2\/partySessions\/[0-9a-f-]+\/members\/[^/]+$/.test(np)) {
      const parts = np.split("/");
      const s = findSession(parts[5]);
      const target = parts[7];
      const members = s ? (s.members || []) : [];
      if (req.method === "GET") {
        const m = members.find(x => String(x.accountId) === target || x.onlineId === target);
        if (!m) return json(res, 404, { error: { code: 4_080_000, message: "Member not found" } });
        return json(res, 200, m);
      }
      if (req.method !== "GET" && s && String(sessionOwnerAccountId(s)) !== String(me.accountId)) {
        throw new HttpError(403, "Only the party owner can change other members.");
      }
      if (req.method === "DELETE" && s) {
        const before = s.members.length;
        s.members = members.filter(x => String(x.accountId) !== target && x.onlineId !== target);
        if (s.members.length !== before) {
          for (const removed of members) {
            if (!s.members.includes(removed)) onPartyExit(s.sessionId, String(removed.accountId));
          }
          removeEmptyParty(s);
          savePartyState(dataDir);
        }
        return json(res, 200, {});
      }
      return json(res, 200, {});
    }
    // Party invitation POST response is parsed by PostParty2SessionInvitationsRequest:
    // it requires both arrays and a string invitationId in every element.
    m = np.match(/^\/api\/sessionManager\/v2\/partySessions\/([0-9a-f-]+)\/invitations(?:\/([0-9a-f-]+))?$/);
    if (m) {
      const session = findSession(m[1]);
      if (!session) throw new HttpError(404, "Session not found.");
      requirePartyMember(session, me.accountId);
      if (m[2]) {
        const invitation = partyInvitations.find(i => i.sessionId === session.sessionId && i.invitationId === m[2]);
        if (!invitation) throw new HttpError(404, "Invitation not found.");
        if (req.method === "GET") return json(res, 200, invitationView(invitation));
        if (req.method === "DELETE") {
          if (invitation.fromAccountId !== String(me.accountId) &&
              String(sessionOwnerAccountId(session)) !== String(me.accountId)) {
            throw new HttpError(403, "Only the sender or party owner can cancel an invitation.");
          }
          partyInvitations = partyInvitations.filter(i => i !== invitation);
          savePartyState(dataDir);
          return json(res, 200, {});
        }
        throw new HttpError(405, "Method not allowed.");
      }
      if (req.method === "GET") {
        return json(res, 200, invitationList(partyInvitations.filter(i => i.sessionId === session.sessionId)));
      }
      if (req.method !== "POST") throw new HttpError(405, "Method not allowed.");
      let request;
      try { request = JSON.parse(req._body || "{}"); }
      catch { throw new HttpError(400, "Invalid invitation body."); }
      if (!Array.isArray(request.invitations) || !Array.isArray(request.invitationsToGroups || [])) {
        throw new HttpError(400, "Invalid invitation body.");
      }
      if (request.invitationsToGroups?.length) throw new HttpError(400, "Group invitations are not supported.");
      const created = [];
      for (const requested of request.invitations) {
        const toAccountId = requested?.to?.accountId;
        if (typeof toAccountId !== "string" || !/^\d{1,20}$/.test(toAccountId) ||
            !db.prepare("SELECT 1 FROM users WHERE accountId=?").get(toAccountId)) {
          throw new HttpError(404, "Invited user not found.");
        }
        if (toAccountId === String(me.accountId)) throw new HttpError(400, "Cannot invite yourself.");
        const existing = partyInvitations.find(i => i.sessionId === session.sessionId &&
          i.toAccountId === toAccountId);
        created.push(existing || {
          invitationId: crypto.randomUUID(), sessionId: session.sessionId,
          fromAccountId: String(me.accountId), toAccountId,
          invitationType: request.invitationType || "NORMAL",
          createdDatetime: now(),
        });
      }
      for (const invitation of created) {
        if (!partyInvitations.includes(invitation)) partyInvitations.push(invitation);
      }
      if (created.length) savePartyState(dataDir);
      return json(res, 200, invitationList(created));
    }
    // Bridges routes (daemon: /%s/bridges, /%s/bridges/%s). Each bridge element
    // needs bridgeId/bridgeToken/bridgeEtag (ParseBridgesData ground truth).
    const bridgePath = np.match(/^\/api\/sessionManager\/v2\/partySessions\/([0-9a-f-]+)\/bridges(?:\/([^/]+))?$/);
    if (bridgePath) {
      const session = findSession(bridgePath[1]);
      requirePartyMember(session, me.accountId);
      const bridges = partyArray(session, "bridges");
      const bridgeId = bridgePath[2];
      const index = bridgeId ? bridges.findIndex(b => b.bridgeId === bridgeId) : -1;
      if (req.method === "GET") {
        if (!bridgeId) return json(res, 200, { bridges });
        if (index < 0) throw new HttpError(404, "Bridge not found.");
        const bridge = bridges[index];
        return json(res, 200, { ...bridge, bridge, bridges: [bridge] });
      }
      if (req.method === "DELETE") {
        if (bridgeId) {
          if (index < 0) throw new HttpError(404, "Bridge not found.");
          bridges.splice(index, 1);
        } else {
          bridges.length = 0;
        }
        touchParty(session);
        return json(res, 200, {});
      }
      if (!["POST", "PATCH", "PUT"].includes(req.method)) throw new HttpError(405, "Method not allowed.");
      const body = partyJsonBody(req);
      const supplied = bridgeId ? [body.bridge || body.bridges?.[0] || body]
        : body.bridges || (body.bridge ? [body.bridge] : [body]);
      if (!Array.isArray(supplied) || !supplied.length || supplied.length > 16) {
        throw new HttpError(400, "Invalid bridges.");
      }
      const changed = [];
      const createdBridges = [];
      const pending = new Map();
      for (const value of supplied) {
        const input = partyObject(value, "bridge");
        const id = partyString(bridgeId || input.bridgeId, "bridgeId", 64);
        if (id.includes("/")) throw new HttpError(400, "Invalid bridgeId.");
        if (bridgeId && input.bridgeId !== undefined && input.bridgeId !== bridgeId) {
          throw new HttpError(400, "bridgeId cannot change.");
        }
        const at = bridges.findIndex(b => b.bridgeId === id);
        if (at < 0 && req.method === "PATCH") throw new HttpError(404, "Bridge not found.");
        const previous = pending.get(id) || (at < 0 ? {} : bridges[at]);
        const bridge = { ...previous, ...input, bridgeId: id,
          bridgeToken: partyString(input.bridgeToken ?? previous.bridgeToken, "bridgeToken", 64),
          bridgeEtag: partyString(input.bridgeEtag ?? previous.bridgeEtag ?? crypto.randomBytes(16).toString("hex"), "bridgeEtag", 32),
        };
        pending.set(id, bridge);
        changed.push(bridge);
        if (at < 0) createdBridges.push(bridge);
      }
      for (const [id, bridge] of pending) {
        const at = bridges.findIndex(b => b.bridgeId === id);
        if (at < 0) bridges.push(bridge); else bridges[at] = bridge;
      }
      touchParty(session);
      if (createdBridges.length) {
        partyPush2.bridgesCreated(session, createdBridges,
          session.members.map(member => member.accountId), me.accountId);
      }
      return json(res, 200, bridgeId
        ? { ...changed[0], bridge: changed[0], bridges: changed }
        : { bridges: changed });
    }
    // Native customMessage is account-directed signaling. Only current party
    // members may receive it; avoid acknowledging an undeliverable payload.
    if (customMessagePath) {
      if (req.method !== "GET") {
        const session = findSession(np.split("/")[5]);
        requirePartyMember(session, me.accountId);
        const body = partyJsonBody(req);
        if (!Array.isArray(body.to) || body.to.length > 16 ||
            body.to.some(to => typeof to?.accountId !== "string" ||
              !isPartyMember(session, to.accountId))) {
          throw new HttpError(403, "Message recipients must be party members.");
        }
        if (typeof body.channel !== "string" || !body.channel ||
            Buffer.byteLength(body.channel) > 64 ||
            typeof body.payload !== "string" || Buffer.byteLength(body.payload) > 0x4000) {
          throw new HttpError(400, "Invalid custom message.");
        }
        npLog({ ts: now(), note: "customMessage received", method: req.method,
          path: pathname, channel: body.channel.slice(0, 64),
          bodyBytes: Buffer.byteLength(req._body || "") });
        const recipients = body.to.length ? body.to.map(to => to.accountId) :
          session.members.filter(member => String(member.accountId) !== String(me.accountId))
            .map(member => member.accountId);
        partyPush2.customMessageCreated(session, body.channel, body.payload,
          recipients, me.accountId, body.withoutSequenceNumber === true);
      }
      return json(res, 200, {});
    }
    // GET a specific session by id (console may fetch it after create).
    if (/^\/api\/sessionManager\/v2\/partySessions\/[0-9a-f-]+$/.test(np) && req.method === "GET") {
      const id = np.split("/")[5];
      const s = findSession(id);
      if (s) {
        return json(res, 200, { v2PartySessions: [partySessionView(s, me.accountId)], totalItemCount: 1 });
      }
      return json(res, 404, { error: { code: 4_080_000, message: "Session not found" } });
    }
    // Bare list GET — daemon parses v2PartySessions array (Bridge::FromJson).
    if (/^\/api\/sessionManager\/v2\/partySessions$/.test(np) && req.method === "GET") {
      const list = visibleParties();
      return json(res, 200, { v2PartySessions: list, totalItemCount: list.length });
    }
    // Owner + friends views — GetFriendsRoomSessionsJob parses v2PartySessions;
    // the users/me job parses v2UserPartySessions ("The type of
    // v2UserPartySessions is expected array" dump error string). Send both.
    // Friends discovery includes visible sessions owned by accepted friends.
    if (/\/sessionManager\/v2\/friends\/partySessions$/.test(np)) {
      const friends = new Set(friendIds(me.accountId));
      const list = visibleParties().filter(s => friends.has(String(sessionOwnerAccountId(s))));
      return json(res, 200, { v2PartySessions: list, v2UserPartySessions: list, totalItemCount: list.length });
    }
    if (/\/sessionManager\/v2\/users\/me\/partySessions$/.test(np)) {
      const list = partySessions.filter(s =>
        String(sessionOwnerAccountId(s)) === String(me.accountId) ||
        (s.members || []).some(m => String(m.accountId) === String(me.accountId)))
        .map(s => partySessionView(s, me.accountId));
      return json(res, 200, { v2PartySessions: list, v2UserPartySessions: list, totalItemCount: list.length });
    }
    // gamingLoungeGroups openPartySessions variant (dump string
    // "/v1/members/me/groups/openPartySessions"): parsed with ExtractArrayValue
    // "openPartySessions" + "results".
    if (/\/gamingLoungeGroups\/v1\/members\/me\/groups\/openPartySessions$/.test(np)) {
      return json(res, 200, { openPartySessions: [], results: [] });
    }
    // voiceChatChannels family (dump templates %s/%s/voiceChatChannels...):
    //   POST   {base}/voiceChatChannels                 (create channel)
    //   GET    {base}/voiceChatChannels                 (list)
    //   *      {base}/voiceChatChannels/{id}[/members[/me.me]|/voiceChatGroups/{gid}[/members[/me.me]]]
    // Field names from dump: voiceChatChannelId, voiceChatChannelName,
    // voiceChatChannelActivated, voiceChatChannelInfo, voiceChatChannelMemberToken.
    // Immutable checks exist for channelType + channelMemberCapacity.
    const partyVcc = np.match(/^\/api\/sessionManager\/v2\/partySessions\/([0-9a-f-]+)\/voiceChatChannels(?:\/(.*))?$/);
    if (partyVcc) {
      const session = findSession(partyVcc[1]);
      requirePartyMember(session, me.accountId);
      const channels = partyArray(session, "voiceChatChannels");
      const parts = partyVcc[2] ? partyVcc[2].split("/") : [];
      if (!parts.length) {
        if (req.method === "GET") return json(res, 200, { voiceChatChannels: channels });
        if (req.method !== "POST") throw new HttpError(405, "Method not allowed.");
        const body = partyJsonBody(req);
        const sources = body.voiceChatChannels || [body];
        if (!Array.isArray(sources) || !sources.length || sources.length > 16) {
          throw new HttpError(400, "Invalid voiceChatChannels.");
        }
        const created = [];
        for (const value of sources) {
          const input = partyObject(value, "voiceChatChannel");
          const id = partyString(input.voiceChatChannelId || crypto.randomUUID(), "voiceChatChannelId");
          if (id.includes("/")) throw new HttpError(400, "Invalid voiceChatChannelId.");
          if (channels.some(ch => ch.voiceChatChannelId === id) ||
              created.some(ch => ch.voiceChatChannelId === id)) throw new HttpError(409, "Voice channel already exists.");
          if (input.voiceChatChannelActivated !== undefined && typeof input.voiceChatChannelActivated !== "boolean") {
            throw new HttpError(400, "Invalid voiceChatChannelActivated.");
          }
          if (input.members !== undefined && !Array.isArray(input.members)) throw new HttpError(400, "Invalid members.");
          if (input.voiceChatGroups !== undefined && !Array.isArray(input.voiceChatGroups)) {
            throw new HttpError(400, "Invalid voiceChatGroups.");
          }
          const ch = {
            ...input,
            voiceChatChannelId: id,
            voiceChatChannelName: input.voiceChatChannelName || "party",
            voiceChatChannelActivated: input.voiceChatChannelActivated ?? true,
            channelType: input.channelType || "PARTY",
            channelMemberCapacity: input.channelMemberCapacity || 16,
            maxMembers: input.maxMembers || 16,
            members: Array.isArray(input.members) ? input.members : [],
            voiceChatChannelInfo: input.voiceChatChannelInfo || {},
            voiceChatGroups: Array.isArray(input.voiceChatGroups) ? input.voiceChatGroups : [],
          };
          created.push(ch);
        }
        channels.push(...created);
        touchParty(session);
        return json(res, 200, { voiceChatChannels: created });
      }
      const index = channels.findIndex(ch => ch.voiceChatChannelId === parts[0]);
      if (index < 0) throw new HttpError(404, "Voice channel not found.");
      const channel = channels[index];
      if (parts.length === 1) {
        if (req.method === "GET") return json(res, 200, { ...channel, voiceChatChannels: [channel] });
        if (req.method === "DELETE") {
          channels.splice(index, 1);
          touchParty(session);
          return json(res, 200, {});
        }
        if (!["PATCH", "PUT"].includes(req.method)) throw new HttpError(405, "Method not allowed.");
        const body = partyJsonBody(req);
        const input = partyObject(body.voiceChatChannels?.[0] || body, "voiceChatChannel");
        if (input.voiceChatChannelId !== undefined && input.voiceChatChannelId !== channel.voiceChatChannelId) {
          throw new HttpError(400, "voiceChatChannelId cannot change.");
        }
        for (const key of ["channelType", "channelMemberCapacity"]) {
          if (input[key] !== undefined && input[key] !== channel[key]) throw new HttpError(400, `${key} cannot change.`);
        }
        if (input.voiceChatChannelActivated !== undefined && typeof input.voiceChatChannelActivated !== "boolean") {
          throw new HttpError(400, "Invalid voiceChatChannelActivated.");
        }
        if (input.members !== undefined && !Array.isArray(input.members)) throw new HttpError(400, "Invalid members.");
        if (input.voiceChatGroups !== undefined && !Array.isArray(input.voiceChatGroups)) {
          throw new HttpError(400, "Invalid voiceChatGroups.");
        }
        const updated = { ...channel, ...input, voiceChatChannelId: channel.voiceChatChannelId };
        channels[index] = updated;
        touchParty(session);
        return json(res, 200, { ...updated, voiceChatChannels: [updated] });
      }
      if (parts[1] === "members" && parts.length <= 3) {
        const members = partyArray(channel, "members");
        if (parts.length === 2 && req.method === "GET") {
          return json(res, 200, { members, totalItemCount: members.length });
        }
        if (parts.length === 2 || parts[2] === "me.me") {
          const at = members.findIndex(m => String(m.accountId) === String(me.accountId));
          if (req.method === "GET") return json(res, 200, at < 0 ? {} : members[at]);
          if (req.method === "DELETE") {
            if (at >= 0) { members.splice(at, 1); touchParty(session); }
            return json(res, 200, {});
          }
          if (!["POST", "PATCH", "PUT"].includes(req.method)) throw new HttpError(405, "Method not allowed.");
          const body = partyJsonBody(req);
          const input = partyObject(body.member || body.members?.[0] || body, "voice channel member");
          if (input.accountId !== undefined && String(input.accountId) !== String(me.accountId)) {
            throw new HttpError(403, "Cannot change another member.");
          }
          const member = { ...(at < 0 ? {} : members[at]), ...input, accountId: String(me.accountId) };
          if (at < 0) members.push(member); else members[at] = member;
          touchParty(session);
          return json(res, 200, parts.length === 2 ? { members: [member] } : member);
        }
      }
      if (parts[1] === "voiceChatGroups" && req.method === "GET") {
        const groups = partyArray(channel, "voiceChatGroups");
        if (parts.length === 2) return json(res, 200, { voiceChatGroups: groups });
        const group = groups.find(g => g.voiceChatGroupId === parts[2]);
        if (parts.length === 3) return json(res, 200, { voiceChatGroups: group ? [group] : [] });
        if (parts[3] === "members") {
          const members = Array.isArray(group?.members) ? group.members : [];
          if (parts.length === 4) return json(res, 200, { members, totalItemCount: members.length });
          if (parts.length === 5 && parts[4] === "me.me") {
            return json(res, 200, members.find(m => String(m.accountId) === String(me.accountId)) || {});
          }
        }
      }
      // Group/member write formats have not been observed on a native PS5.
      throw new HttpError(501, "Voice channel subresource format not observed.");
    }
    // Game-session voice paths are separate from native party sessions.
    if (/\/voiceChatChannels(?:\/.*)?$/.test(np)) return json(res, 200, { voiceChatChannels: [] });
    m = np.match(/^\/api\/sessionManager\/v2\/users\/me\/partySessionsInvitations(?:\/([0-9a-f-]+)(?:\/(accept|decline))?)?$/);
    if (m) {
      // Daemon parses openPartySessions[%u].inviter (ExtractObjectValue,
      // dump 99363b34); a second parser does GetAt("invitations") and
      // requires a string invitationId. Keep unknown openPartySessions empty
      // until its nonempty element shape is established.
      const incoming = partyInvitations.filter(i => i.toAccountId === String(me.accountId) && findSession(i.sessionId));
      if (!m[1]) {
        if (req.method !== "GET") throw new HttpError(405, "Method not allowed.");
        const list = incoming.map(invitationView);
        return json(res, 200, {
          partySessionInvitations: list, invitations: list,
          openPartySessions: [], results: [], totalItemCount: list.length,
        });
      }
      const invitation = incoming.find(i => i.invitationId === m[1]);
      if (!invitation) throw new HttpError(404, "Invitation not found.");
      if (req.method === "GET" && !m[2]) return json(res, 200, invitationView(invitation));
      if (req.method === "DELETE" || (req.method === "POST" && m[2] === "decline")) {
        partyInvitations = partyInvitations.filter(i => i !== invitation);
        savePartyState(dataDir);
        return json(res, 200, {});
      }
      if (req.method === "POST" && m[2] === "accept") {
        // The console supplies its exact member payload in the subsequent
        // /partySessions/{id}/members/me join; consume the invite then.
        return json(res, 200, { v2PartySessions: [partySessionView(findSession(invitation.sessionId), me.accountId)] });
      }
      throw new HttpError(405, "Method not allowed.");
    }
    // Native rtcBridge first creates a bridge with an empty request body.
    // There is no known hosting type to mint one from scratch, so only a
    // pre-provisioned bridge on the caller's single owned party can succeed.
    if (/^\/(?:api\/)?v1\/bridges$/.test(rtcBridgePath)) {
      if (req.method !== "POST") throw new HttpError(405, "Method not allowed.");
      const body = partyJsonBody(req);
      if (Object.keys(body).length) throw new HttpError(400, "Expected an empty bridge request.");
      const owned = partySessions.filter(s => String(sessionOwnerAccountId(s)) === String(me.accountId));
      if (owned.length !== 1) throw new HttpError(409, "One owned party is required to create a bridge.");
      const ready = (Array.isArray(owned[0].bridges) ? owned[0].bridges : []).filter(b =>
        typeof b.bridgeId === "string" && b.bridgeId &&
        typeof b.bridgeToken === "string" && b.bridgeToken &&
        typeof b.bridgeHostingType === "string" && b.bridgeHostingType.trim());
      if (ready.length !== 1) throw new HttpError(503, "Native bridge hosting type unavailable.");
      const { bridgeId, bridgeToken, bridgeHostingType } = ready[0];
      return json(res, 200, { bridge: { bridgeId, bridgeToken, bridgeHostingType } });
    }
    // Native rtcBridge uses the v1 bridge service, separate from the
    // sessionManager bridge resource. A peer can be pending without SDP, but
    // this backend has no media negotiation engine to produce an offer.
    const rtcPeerPath = rtcBridgePath.match(/^\/(?:api\/)?v1\/bridges\/([^/]+)\/peers(?:\/([^/]+)(?:\/(offer|answer))?)?$/);
    if (rtcPeerPath) {
      const [, bridgeId, peerId, operation] = rtcPeerPath;
      const session = partySessions.find(s => Array.isArray(s.bridges) &&
        s.bridges.some(b => b.bridgeId === bridgeId));
      requirePartyMember(session, me.accountId);
      const bridge = session.bridges.find(b => b.bridgeId === bridgeId);
      const peerView = peer => ({ peerId: peer.peerId, bridgeHostingType: peer.bridgeHostingType });
      const current = rtcBridgePeers.find(p => p.sessionId === session.sessionId &&
        p.bridgeId === bridgeId && p.peerId === peerId);
      if (!peerId) {
        if (req.method === "GET") {
          return json(res, 200, { peers: rtcBridgePeers.filter(p =>
            p.sessionId === session.sessionId && p.bridgeId === bridgeId).map(peerView) });
        }
        if (req.method !== "POST") throw new HttpError(405, "Method not allowed.");
        // The daemon presents this capability in X-PSN-BRIDGE-TOKEN, not in
        // its empty JSON body. Compare fixed-size digests to avoid a
        // length-dependent token comparison.
        const presented = req.headers["x-psn-bridge-token"];
        const expected = bridge.bridgeToken;
        const tokenMatches = crypto.timingSafeEqual(
          sha256(typeof presented === "string" ? presented : ""),
          sha256(typeof expected === "string" ? expected : ""));
        if (typeof presented !== "string" || !presented ||
            typeof expected !== "string" || !expected || !tokenMatches) {
          throw new HttpError(403, "Invalid bridge token.");
        }
        const body = partyJsonBody(req);
        if (Object.keys(body).length) throw new HttpError(400, "Expected an empty peer request.");
        // The native parser requires a nonempty hosting type string. Until a
        // real bridge supplies one, fail instead of inventing a value.
        if (typeof bridge.bridgeHostingType !== "string" || !bridge.bridgeHostingType.trim()) {
          throw new HttpError(503, "Bridge hosting type unavailable.");
        }
        partyString(bridge.bridgeHostingType, "bridgeHostingType");
        let peer = rtcBridgePeers.find(p => p.sessionId === session.sessionId &&
          p.bridgeId === bridgeId && p.accountId === String(me.accountId));
        if (!peer) {
          if (rtcBridgePeers.filter(p => p.sessionId === session.sessionId && p.bridgeId === bridgeId).length >= 16) {
            throw new HttpError(409, "Bridge peer limit reached.");
          }
          peer = {
            sessionId: session.sessionId, bridgeId, accountId: String(me.accountId),
            peerId: crypto.randomUUID(), bridgeHostingType: bridge.bridgeHostingType,
            state: "pending", createdDatetime: now(),
          };
          rtcBridgePeers.push(peer);
          savePartyState();
        }
        return json(res, 201, { peer: peerView(peer) });
      }
      if (!current) throw new HttpError(404, "Bridge peer not found.");
      if (req.method === "GET" && !operation) return json(res, 200, { peer: peerView(current) });
      if (req.method === "DELETE" && !operation) {
        if (current.accountId !== String(me.accountId)) throw new HttpError(403, "Not your bridge peer.");
        rtcBridgePeers = rtcBridgePeers.filter(p => p !== current);
        savePartyState();
        return json(res, 200, {});
      }
      if ((operation === "offer" || operation === "answer") && req.method === "POST") {
        if (current.accountId !== String(me.accountId)) throw new HttpError(403, "Not your bridge peer.");
        partyJsonBody(req);
        // A 200 here would claim a usable remote offer or accepted answer.
        // Both need a real media peer; never synthesize SDP or acknowledge it.
        throw new HttpError(503, "Native bridge media negotiation unavailable.");
      }
      throw new HttpError(405, "Method not allowed.");
    }
    if (/\/sessionManager\/v2\/users\/me\/gameSessions$/.test(np)) {
      return json(res, 200, { gameSessions: [] });
    }

    // v1 sessions API family (dump strings 0x6F0C0Cxx area): the daemon's
    // rtc_bridge/bridgeSignaling layer uses /v1/sessions/partySessions...
    // Mirror the sessionManager shapes. fields=sessionId,members,maxMembers,
    // bridge,customData1,customData2 confirms which members the daemon reads.
    if (/\/(?:api\/)?v1\/sessions\/partySessions$/.test(np)) {
      const list = visibleParties();
      return json(res, 200, { sessions: list, totalItemCount: list.length });
    }
    if (/\/(?:api\/)?v1\/sessions\/partySessions\/[0-9a-f-]+$/.test(np)) {
      return json(res, 200, partySessionView(findSession(np.split("/")[np.split("/").length - 1]), me.accountId) || {});
    }
    if (/\/(?:api\/)?v1\/sessions\/partySessions\/[0-9a-f-]+\/members$/.test(np)) {
      const id = np.split("/")[np.split("/").length - 2];
      const s = findSession(id);
      const members = s ? (s.members || []) : [];
      return json(res, 200, { members, totalItemCount: members.length });
    }
    if (/\/(?:api\/)?v1\/sessions\/partySessions\/[0-9a-f-]+\/bridge$/.test(np)) {
      const session = findSession(np.split("/")[np.split("/").length - 2]);
      requirePartyMember(session, me.accountId);
      return json(res, 200, { bridges: partyArray(session, "bridges") });
    }
    if (/\/(?:api\/)?v1\/sessions\/partySessions\/[0-9a-f-]+\/binaryMessages$/.test(np)) {
      npLog({ ts: now(), note: "v1 binaryMessages accepted", bodyBytes: Buffer.byteLength(req._body || "") });
      return json(res, 200, {});
    }
    // SDK-lib signalingSessions family (dump 0x6F0BED16 cluster):
    //   /v1/sessions/signalingSessions[/%s[/members|/bridge|/binaryMessages]]
    // Create body template: {"sessions":[{"members":[{"accountId":"%lu","platform":"%s"}]}]}
    // Same generic handling as partySessions; sessions list mirrors live store.
    if (/\/(?:api\/)?v1\/sessions\/signalingSessions$/.test(np)) {
      return json(res, 200, { sessions: [], totalItemCount: 0 });
    }
    if (/\/(?:api\/)?v1\/sessions\/signalingSessions\/[^/]+$/.test(np) && req.method === "GET") {
      return json(res, 200, {});
    }
    if (/\/(?:api\/)?v1\/sessions\/signalingSessions\/[^/]+\/(members|bridge|binaryMessages)$/.test(np)) {
      if (req.method !== "GET") console.log("[SIGSESS]", req.method, np, "bytes", Buffer.byteLength(req._body || ""));
      if (/members$/.test(np)) return json(res, 200, { members: [], totalItemCount: 0 });
      if (/bridge$/.test(np)) return json(res, 200, { bridges: [] });
      return json(res, 200, {});
    }
    // playerSessions family: /v1/playerSessions/%s[/members/me]
    if (/\/(?:api\/)?v1\/playerSessions\/[^/]+$/.test(np)) {
      return json(res, 200, {});
    }
    if (/\/(?:api\/)?v1\/playerSessions\/[^/]+\/members\/me$/.test(np)) {
      if (req.method !== "GET") console.log("[PLAYERSESS]", req.method, np, "bytes", Buffer.byteLength(req._body || ""));
      return json(res, 200, {});
    }
    // pushContexts registration (session member push context):
    //   %s/%s/member/me/pushContexts body {"pushContexts":[{"pushContextId":"%s"}]}
    if (/\/member\/me\/pushContexts$/.test(np)) {
      console.log("[PUSHCTX]", req.method, np, "bytes", Buffer.byteLength(req._body || ""));
      return json(res, 200, {});
    }
    // Remaining rtc_bridge paths have no observed console request or known
    // response schema. Log metadata and fail explicitly until they are traced.
    if (rtcSignalingCandidate) {
      npLog({ ts: now(), note: "rtc_bridge rest unavailable", method: req.method,
        path: pathname, bodyBytes: Buffer.byteLength(req._body || "") });
      throw new HttpError(501, "Native RTC signaling unavailable.");
    }


    // ScePartyDaemon passes this signed v1 envelope to /dev/envelope with
    // content ID 27 before parsing its JSON. Serve the unchanged public file;
    // the old key=value response failed the daemon's minimum-length check.
    if (/party_config\.env$/.test(np) || /\/party\/.*config/.test(np)) {
      const body = readFileSync(new URL("./party_config_sony_v1.env", import.meta.url));
      if (body.length !== 2340 || sha256(body).toString("hex").toUpperCase() !==
          "2FA23EB59E924F3F01D346B4AB104FCC7DE4E702325E2C7FEE76B9B99B92BB69") {
        throw new HttpError(503, "Party configuration unavailable.");
      }
      npLog({ ts: now(), note: "party_config.env authentic envelope served", path: pathname, bytes: body.length });
      res.writeHead(200, {
        "Content-Type": "text/plain", "Content-Length": body.length,
        "Last-Modified": "Fri, 24 Jul 2026 03:59:44 GMT",
      });
      return res.end(body);
    }

    // Acknowledge events without persisting their contents.
    if (/\/v1\/events$/.test(np) || /bclog/.test(np)) {
      return json(res, 200, {});
    }

    // Catch-all for the generic sessionManager shape used by other GETs.
    if (/\/sessionManager\//.test(np)) {
      return json(res, 200, {});
    }

    return json(res, 200, {});
  }

  function boundAccountId(req) {
    try {
      const user = resolveUser(req);
      return req._npAuthMode === "bound" ? user?.accountId ?? null : null;
    } catch {
      return null;
    }
  }

  function authenticateVoiceToken(token) {
    if (typeof token !== "string" || !/^[A-Za-z0-9_-]{15}$/.test(token)) return null;
    const req = { headers: { authorization: `Bearer ${token}` } };
    try {
      const user = resolveUser(req);
      if (req._npAuthMode !== "bound" || !user) return null;
      return { accountId: String(user.accountId), onlineId: user.onlineId,
        expiresAt: Date.now() + 24 * 60 * 60 * 1000,
        tokenHash: crypto.createHash("sha256").update(token).digest("hex") };
    } catch { return null; }
  }

  return { handle, boundAccountId, authenticateVoiceToken, canDeliverPush2,
    voiceJoined, voiceLeft, close,
    hasPartyMember: (id, accountId) => !partyUnavailable && isPartyMember(findSession(id), accountId),
    authenticateBound: req => !!boundAccountId(req) };
}
