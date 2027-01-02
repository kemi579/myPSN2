// myPSN2 product routes mounted on top of the Freedom core dispatcher.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { HttpError, json, readJson } from "../vendor/freedom-network/server/http.mjs";
import { avatarPng } from "../vendor/freedom-network/server/avatar.mjs";

const WEB_DIR = path.resolve(import.meta.dirname, "../web");
const STATIC = {
  "/mypsn/": ["index.html", "text/html; charset=utf-8"],
  "/mypsn/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/mypsn/app.css": ["app.css", "text/css; charset=utf-8"],
  "/mypsn/favicon.svg": ["favicon.svg", "image/svg+xml"],
};

export function createMyPsnExtension({ config, orgs }) {
  /* Last IP the console itself contacted us from (discovery probe or
   * console register/login). Lets the server point the operator at the
   * external activator's web UI on that exact console
   * (MangoScango/Epinorr step of the pre-activation chain) without anyone
   * typing the console IP. The activator stays an external tool; this is
   * only an address hint derived from the console's own connection. */
  let lastConsoleIp = null;
  function clientIp(req) {
    const addr = req.socket?.remoteAddress || "";
    return addr.startsWith("::ffff:") ? addr.slice("::ffff:".length) : addr;
  }
  function activatorUrl() {
    if (!lastConsoleIp) return null;
    const host = lastConsoleIp.includes(":") ? `[${lastConsoleIp}]` : lastConsoleIp;
    return `http://${host}:6769`;
  }

  function session(req, core) {
    const match = /^Bearer ([A-Za-z0-9_-]+)$/i.exec(req.headers.authorization || "");
    const user = match && core.auth.authenticate(match[1]);
    if (!user) throw new HttpError(401, "Sign in to myPSN2.");
    return user.accountId;
  }

  function send(res, status, object) {
    json(res, status, object);
    return true;
  }

  async function handle(req, res, pathname, core) {
    orgs.attachCore(core.db);
    if (pathname === "/mypsn2/discover" || pathname.startsWith("/freedom/api/console/")) {
      const ip = clientIp(req);
      if (ip) lastConsoleIp = ip;
    }
    const method = req.method;
    if (pathname === "/" || pathname === "/mypsn") {
      res.writeHead(302, { Location: "/mypsn/" });
      res.end();
      return true;
    }

    /* LAN auto-discovery probe used by the Sign In title: it sweeps
     * 192.168.0.x:9443 and POSTs here so the console finds this PC without
     * any typed IP address. The literal token is what the title checks. */
    if (pathname === "/mypsn2/discover") {
      if (method !== "GET" && method !== "POST") throw new HttpError(405, "Method not allowed.");
      return send(res, 200, { ok: true, service: "mypsn2", v: 1 });
    }

    /* Activator-fork endpoints (fork/mangoscango-mypsn2 "myPSN2 link" panel).
     * Browser-mediated: the fork's web UI runs on a PC/phone and reads these
     * cross-origin (CORS *; an accountId/avatar is a pairing-grade
     * identifier, not a credential). The console payload itself never calls
     * them, and they deliberately do not update lastConsoleIp above. */
    if (pathname.startsWith("/mypsn2/activator/")) {
      if (method === "OPTIONS") {
        res.writeHead(204, {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type",
          "Access-Control-Max-Age": "86400",
        });
        res.end();
        return true;
      }
      if (method !== "GET" && method !== "HEAD") throw new HttpError(405, "Method not allowed.");
      const aurl = new URL(req.url, "http://localhost");
      const onlineId = aurl.searchParams.get("onlineId") || "";
      const user = onlineId
        ? core.db.prepare("SELECT accountId, onlineId FROM users WHERE onlineId=?").get(onlineId)
        : null;
      const corsJson = (status, obj) => {
        res.writeHead(status, {
          "Content-Type": "application/json",
          "Cache-Control": "no-cache",
          "Access-Control-Allow-Origin": "*",
        });
        res.end(method === "HEAD" ? undefined : JSON.stringify(obj));
        return true;
      };
      if (pathname === "/mypsn2/activator/account") {
        if (!onlineId) return corsJson(400, { ok: false, error: "onlineId is required" });
        if (!user) return corsJson(404, { ok: false, error: "no such myPSN2 user" });
        const dec = String(user.accountId);
        return corsJson(200, {
          ok: true,
          onlineId: user.onlineId,
          accountIdDec: dec,
          accountIdHex: "0x" + BigInt(dec).toString(16),
        });
      }
      if (pathname === "/mypsn2/activator/avatar") {
        if (!onlineId) return corsJson(400, { ok: false, error: "onlineId is required" });
        if (!user) return corsJson(404, { ok: false, error: "no such myPSN2 user" });
        const file = path.join(config.dataDir, "avatars", `${user.accountId}.png`);
        if (!existsSync(file)) return corsJson(404, { ok: false, error: "no custom avatar" });
        const image = avatarPng(config.dataDir, String(user.accountId));
        res.writeHead(200, {
          "Content-Type": "image/png",
          "Content-Length": image.length,
          "Cache-Control": "no-cache",
          "Access-Control-Allow-Origin": "*",
        });
        res.end(method === "HEAD" ? undefined : image);
        return true;
      }
      return corsJson(404, { ok: false, error: "unknown activator endpoint" });
    }

    if (pathname === "/freedom/health" || pathname === "/mypsn/health") {
      const accounts = core.db.prepare("SELECT COUNT(*) AS c FROM users").get().c;
      const online = core.db.prepare("SELECT COUNT(*) AS c FROM users WHERE onlineStatus!='offline'").get().c;
      return send(res, 200, {
        ok: true,
        network: config.name,
        version: "0.1.0",
        base: "freedom-network",
        region: config.region,
        hostName: config.hostName,
        consoleTitleId: config.consoleTitleId || "PPSA93939",
        inviteRequired: config.inviteRequired,
        accounts,
        online,
        ...orgs.stats(),
        consoleIp: lastConsoleIp,
        activatorUrl: activatorUrl(),
      });
    }

    if (STATIC[pathname]) {
      if (method !== "GET" && method !== "HEAD") throw new HttpError(405, "Method not allowed.");
      const [file, type] = STATIC[pathname];
      const data = readFileSync(path.join(WEB_DIR, file));
      res.writeHead(200, {
        "Content-Type": type,
        "Content-Length": data.length,
        "Cache-Control": "no-cache",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(method === "HEAD" ? undefined : data);
      return true;
    }

    if (!pathname.startsWith("/mypsn/api/")) return false;
    const url = new URL(req.url, "http://localhost");
    const route = pathname.slice("/mypsn/api/".length);

    if (method === "GET" && route === "network") {
      const accounts = core.db.prepare("SELECT COUNT(*) AS c FROM users").get().c;
      const online = core.db.prepare("SELECT COUNT(*) AS c FROM users WHERE onlineStatus!='offline'").get().c;
      const friendships = core.db.prepare("SELECT COUNT(*) AS c FROM relationships WHERE accepted=1").get().c;
      return send(res, 200, {
        network: {
          name: config.name,
          region: config.region,
          version: "0.1.0",
          base: "freedom-network",
          hostName: config.hostName,
          consoleTitleId: config.consoleTitleId || "PPSA93939",
        },
        stats: { accounts, online, friendships, ...orgs.stats() },
        organizations: orgs.list(),
        nodes: orgs.discovery({ status: "all" }),
        inviteRequired: config.inviteRequired,
      });
    }

    if (method === "GET" && route === "discovery") {
      return send(res, 200, {
        nodes: orgs.discovery({
          org: url.searchParams.get("org") || "",
          kind: url.searchParams.get("kind") || "",
          status: url.searchParams.get("status") || "online",
        }),
      });
    }

    if (route === "organizations") {
      if (method === "GET") {
        const mine = url.searchParams.get("mine") === "1";
        return send(res, 200, { organizations: orgs.list({ ownerAccountId: mine ? session(req, core) : null }) });
      }
      if (method === "POST") {
        const accountId = session(req, core);
        const organization = orgs.create(await readJson(req), accountId);
        return send(res, 201, { organization });
      }
    }

    const orgMatch = route.match(/^organizations\/([A-Za-z0-9_-]{2,40})(?:\/(.*))?$/);
    if (!orgMatch) throw new HttpError(404, "Route not found.");
    const orgId = orgMatch[1];
    const sub = orgMatch[2] || "";

    if (!sub && method === "GET") return send(res, 200, { organization: orgs.get(orgId) });
    if (sub === "join" && method === "POST") return send(res, 200, { organization: orgs.join(orgId, session(req, core)) });
    if (sub === "leave" && method === "DELETE") return send(res, 200, { organization: orgs.leave(orgId, session(req, core)) });
    if (sub === "members" && method === "POST") {
      const body = await readJson(req);
      return send(res, 200, { organization: orgs.addMember(orgId, session(req, core), body.accountId, body.onlineId, body.role) });
    }
    if (sub === "nodes" && method === "POST") {
      return send(res, 201, { node: orgs.addNode(orgId, session(req, core), await readJson(req)) });
    }

    const nodeMatch = sub.match(/^nodes\/([A-Za-z0-9_-]{2,40})$/);
    if (nodeMatch) {
      const nodeId = nodeMatch[1];
      if (method === "PATCH") {
        return send(res, 200, { node: orgs.updateNode(orgId, nodeId, session(req, core), await readJson(req)) });
      }
      if (method === "DELETE") {
        return send(res, 200, orgs.deleteNode(orgId, nodeId, session(req, core)));
      }
    }
    throw new HttpError(404, "Route not found.");
  }

  return handle;
}
