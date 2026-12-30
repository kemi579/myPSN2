import http from "node:http";
import { appendFile, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { createAuth } from "./auth.mjs";
import { openDatabase } from "./database.mjs";
import { deviceLinks } from "./device.mjs";
import { HttpError, json } from "./http.mjs";
import { createRealtime } from "./realtime.mjs";
import { createVoiceRelay } from "./voice-relay.mjs";
import { createSaves } from "./saves.mjs";
import { createSocial } from "./social.mjs";
import { createNpShell } from "./npshell.mjs";
import { createConsoleProvision } from "./console-provision.mjs";
import { createConsoleProvisionBridge } from "./console-provision-bridge.mjs";
import { createPush2Diagnostic } from "./push2-diagnostic.mjs";

const project = path.resolve(import.meta.dirname, "..");
const types = {
  html: "text/html; charset=utf-8", css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8", svg: "image/svg+xml", webmanifest: "application/manifest+json",
};
const assets = new Map();
assets.set("/link", path.join(project, "pc-companion", "link.html"));
assets.set("/freedom/link.js", path.join(project, "pc-companion", "link.js"));
for (const file of ["index.html", "app.css", "app.js", "voice.js", "mark.svg", "landscape.svg", "manifest.webmanifest"]) {
  assets.set("/freedom/" + file, path.join(project, "pc-companion", file));
}
for (const file of ["index.html", "console.css", "console.js", "party.js", "party.css"]) {
  assets.set("/freedom/console/" + file, path.join(project, "console", file));
}

function serveAsset(req, res, pathname) {
  if (pathname === "/" || pathname === "/freedom" || pathname === "/freedom/console") {
    res.writeHead(302, { Location: pathname === "/" ? "/freedom/" : pathname + "/" });
    res.end();
    return true;
  }
  const file = assets.get(pathname.endsWith("/") ? pathname + "index.html" : pathname);
  if (!file) return false;
  const data = readFileSync(file);
  res.writeHead(200, {
    "Content-Type": types[path.extname(file).slice(1)],
    "Content-Length": data.length,
    "Content-Security-Policy": "default-src 'self'; img-src 'self' data:; connect-src 'self' wss: ws:; media-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    "Permissions-Policy": "camera=(), geolocation=(), microphone=(self)",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
  });
  res.end(req.method === "HEAD" ? undefined : data);
  return true;
}

export function createFreedom({
  dataDir = process.env.FREEDOM_DATA_DIR || path.join(import.meta.dirname, "data"),
  logDir = process.env.FREEDOM_LOG_DIR || path.join(import.meta.dirname, "logs"),
  inviteCode = process.env.FREEDOM_INVITE_CODE?.trim() || "",
  trustProxy = process.env.FREEDOM_TRUST_PROXY === "1",
  publicOrigin = process.env.FREEDOM_ORIGIN || "",
  push2Diagnostic = {
    enabled: process.env.FREEDOM_PUSH2_DIAGNOSTIC === "1",
    fqdn: process.env.FREEDOM_PUSH2_FQDN || "",
  },
  npWsDiagnostic = process.env.FREEDOM_NP_WS_DIAGNOSTIC === "1",
  voiceDisconnectGraceMs = 90_000,
  provisionBridge = process.env.FREEDOM_PROVISION_BRIDGE === "1" ? {
    webDbPath: process.env.FREEDOM_WEB_DB_PATH || "/var/lib/freedom/freedom.sqlite",
    keyPath: process.env.FREEDOM_PROVISION_KEY_PATH || "/etc/freedom/provision.key",
  } : null,
  saves,
  // myPSN2 integration point: optional (req, res, pathname, core) => Promise<boolean>.
  // Returning true means the extension handled the request completely.
  // `core` exposes the live { db, auth, social, realtime } instances.
  extension = null,
} = {}) {
  if (process.env.NODE_ENV === "production" && !inviteCode) throw new Error("Set FREEDOM_INVITE_CODE in production.");
  if (publicOrigin && (new URL(publicOrigin).origin !== publicOrigin || !publicOrigin.startsWith("https://"))) {
    throw new Error("FREEDOM_ORIGIN should be an HTTPS origin without a trailing slash.");
  }
  mkdirSync(logDir, { recursive: true, mode: 0o700 });
  const db = openDatabase(dataDir);
  const auth = createAuth({ db, inviteCode, trustProxy });
  const server = http.createServer(onRequest);
  const npShell = createNpShell({
    db, logDir, dataDir, trustProxy,
    onPartyExit: (id, accountId) => voiceRelay.removeMember(id, accountId),
    voiceDisconnectGraceMs,
    publishPush2: (accountId, event) => push2.publish(accountId, event),
  });
  const push2 = createPush2Diagnostic({
    logDir, ...push2Diagnostic, boundAccountId: req => npShell.boundAccountId(req),
    canDeliver: (accountId, event) => npShell.canDeliverPush2(accountId, event),
  });
  const social = createSocial(db, (id, event) => realtime.notify(id, event));
  const realtime = createRealtime({
    server, authenticate: auth.authenticate,
    connected: id => social.connection(id, true),
    disconnected: id => social.connection(id, false),
    push2Upgrade: push2.enabled ? push2.upgrade : null,
    npWsDiagnostic,
    logDir,
  });
  const voiceRelay = createVoiceRelay({ server,
    authenticate: (token, nativePartyOnly) => nativePartyOnly
      ? npShell.authenticateVoiceToken(token) : auth.authenticate(token),
    hasPartyMember: npShell.hasPartyMember,
    onPartyJoin: npShell.voiceJoined, onPartyLeave: npShell.voiceLeft });
  const handleSaves = createSaves({ db, dataDir, notify: realtime.notify, ...saves });
  const consoleProvision = createConsoleProvision({ dataDir });
  const consoleProvisionBridge = provisionBridge && createConsoleProvisionBridge({
    npDataDir: dataDir, ...provisionBridge,
  });
  const links = deviceLinks({ auth, social, publicOrigin, consoleProvision });
  const heartbeat = setInterval(() => { social.expire(); links.expire(); }, 30000).unref();

  async function dispatch(req, res, pathname) {
    if (extension && await extension(req, res, pathname, { db, auth, social, realtime })) return;
    if (pathname === "/internal/freedom-console-provision") {
      if (!consoleProvisionBridge) throw new HttpError(404, "Route not found.");
      return consoleProvisionBridge.handle(req, res);
    }
    if (pathname === "/np/freedom/saves" || pathname.startsWith("/np/freedom/saves/")) {
      const accountId = npShell.boundAccountId(req);
      if (!accountId) throw new HttpError(401, "Bound Freedom console sign-in required.");
      const savePath = "/freedom/api" + pathname.slice("/np/freedom".length);
      return handleSaves(req, res, savePath, accountId);
    }
    if (push2.enabled && pathname === "/np/serveraddr") {
      return push2.handleDiscovery(req, res);
    }
    if (pathname === "/np/pushRelay/poll" || pathname === "/np/pushRelay/ack") {
      if (!push2.enabled) throw new HttpError(404, "Route not found.");
      return push2.handleRelay(req, res, pathname);
    }
    if (!pathname.startsWith("/freedom/") && pathname !== "/link") {
      return npShell.handle(req, res, pathname, req.url);
    }
    if (req.method === "GET" || req.method === "HEAD") {
      if (pathname === "/freedom/health") {
        return json(res, 200, { ok: true, network: "Freedom", version: "1.0.0", inviteRequired: !!inviteCode });
      }
      if (pathname === "/freedom/party-qr.svg") return links.partyQr(req, res);
      if (serveAsset(req, res, pathname)) return;
    }
    if (!pathname.startsWith("/freedom/api/")) throw new HttpError(404, "Route not found.");
    const route = pathname.slice("/freedom/api".length);
    if (req.method === "POST" && route === "/device/start") return links.start(req, res);
    if (req.method === "POST" && route === "/device/start-code") return links.start(req, res, { native: true });
    if (req.method === "POST" && route === "/device/poll") return links.poll(req, res);
    const bindConsole = route === "/console/login" || route === "/console/register";
    if (req.method === "POST" && (bindConsole || route === "/login" || route === "/register")) {
      const register = route.endsWith("/register");
      const accountId = await auth.verifyCredentials(req, register);
      const user = social.user(accountId);
      let npToken;
      if (bindConsole) {
        if (!/^[A-Za-z0-9_-]{3,16}$/.test(user.onlineId)) {
          throw new HttpError(400, "This Freedom ID needs 3 to 16 letters, numbers, underscores or hyphens for PS5.");
        }
        try {
          npToken = consoleProvision.provision(accountId);
        } catch {
          throw new HttpError(503, register
            ? "Freedom account created. Sign in later to finish linking this console."
            : "Unable to link this console. Please sign in again later.");
        }
      }
      const { token, expiresAt } = auth.issueSession(accountId);
      return json(res, register ? 201 : 200, {
        token, expiresAt, npToken, user: bindConsole ? { accountId, onlineId: user.onlineId } : user,
      });
    }
    const bearer = /^Bearer ([A-Za-z0-9_-]+)$/i.exec(req.headers.authorization || "");
    const authUser = bearer && auth.authenticate(bearer[1]);
    if (!authUser) throw new HttpError(401, "Sign in to Freedom.");
    const { accountId, tokenHash } = authUser;
    if (req.method === "POST" && route === "/device/approve") return links.approve(req, res, accountId);
    if (route === "/logout" && req.method === "POST") {
      db.prepare("DELETE FROM sessions WHERE tokenHash=?").run(tokenHash);
      realtime.revoke(tokenHash);
      voiceRelay.revoke(tokenHash);
      return json(res, 200, { ok: true });
    }
    if (route === "/saves" || route.startsWith("/saves/")) {
      return handleSaves(req, res, pathname, accountId);
    }
    return social.handle(req, res, route, accountId);
  }

  async function onRequest(req, res) {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    const pathname = req.url.split("?", 1)[0];
    res.once("finish", () => {
      // Keep credentials, account IDs, file names, query strings and request bodies out of logs.
      const route = pathname.match(/^\/freedom\/(?:api\/)?[a-z]+(?=\/|$)/)?.[0] || "other";
      const entry = { ts: new Date().toISOString(), method: req.method, route, status: res.statusCode };
      appendFile(path.join(logDir, "requests.jsonl"), JSON.stringify(entry) + "\n", { mode: 0o600 }, err => {
        if (err) console.error("Request log write failed:", err.code);
      });
    });
    try {
      await dispatch(req, res, pathname);
    } catch (err) {
      if (!(err instanceof HttpError) && err.code !== "ECONNRESET") console.error("Request failed:", err.code || err.name);
      if (res.headersSent || res.destroyed) return res.destroy();
      if (!req.complete) {
        res.setHeader("Connection", "close");
        req.resume();
      }
      if (err instanceof HttpError) json(res, err.status, { error: err.message });
      else json(res, 500, { error: "Unable to complete the request." });
    }
  }

  async function close() {
    clearInterval(heartbeat);
    realtime.close();
    voiceRelay.close();
    npShell.close();
    push2.close();
    const deadline = setTimeout(() => server.closeAllConnections(), 15000).unref();
    await new Promise(resolve => server.close(resolve));
    clearTimeout(deadline);
    db.close();
    consoleProvisionBridge?.close();
  }
  return { server, close, db, dataDir, push2 };
}

if (import.meta.main) {
  const app = createFreedom();
  app.server.listen(Number(process.env.FREEDOM_PORT ?? 9443), "127.0.0.1", () => {
    console.log("Freedom listening on http://127.0.0.1:" + app.server.address().port + "/freedom/");
  });
  for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => app.close());
}
