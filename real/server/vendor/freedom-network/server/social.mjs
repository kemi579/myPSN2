import { HttpError, json, readJson, stringField } from "./http.mjs";

const fields = "accountId,onlineId,aboutMe,onlineStatus,playingTitleId,playingTitleName,platform,lastOnlineDate";
const now = () => new Date().toISOString();
const pair = "(sender=?1 AND recipient=?2) OR (sender=?2 AND recipient=?1)";

export function createSocial(db, notify) {
  db.exec("UPDATE users SET onlineStatus='offline' WHERE onlineStatus!='offline'");
  const byId = db.prepare("SELECT " + fields + " FROM users WHERE accountId=?");
  const friendIds = db.prepare("SELECT CASE WHEN sender=? THEN recipient ELSE sender END AS id FROM relationships WHERE accepted=1 AND (sender=? OR recipient=?)");
  const friends = db.prepare("SELECT " + fields + ",sender,accepted FROM relationships JOIN users ON accountId=CASE WHEN sender=? THEN recipient ELSE sender END WHERE sender=? OR recipient=? ORDER BY onlineId");
  const online = new Set();
  function user(id) { return byId.get(id); }
  function broadcast(id) {
    notify(id, { type: "presence" });
    for (const { id: friend } of friendIds.all(id, id, id)) notify(friend, { type: "presence" });
  }

  function connection(id, active) {
    if (active) online.add(id);
    else online.delete(id);
    const status = active ? (user(id).onlineStatus === "away" ? "away" : "online") : "offline";
    db.prepare("UPDATE users SET onlineStatus=?, lastOnlineDate=? WHERE accountId=?").run(status, now(), id);
    broadcast(id);
  }

  // HTTP-only clients renew presence via PUT. Connected companions have a socket heartbeat.
  function expire() {
    const before = new Date(Date.now() - 120000).toISOString();
    for (const { accountId } of db.prepare("SELECT accountId FROM users WHERE onlineStatus!='offline' AND lastOnlineDate<?").all(before)) {
      if (!online.has(accountId)) connection(accountId, false);
    }
  }

  function list(id) {
    const result = { friends: [], incoming: [], outgoing: [] };
    for (const { sender, accepted, ...other } of friends.all(id, id, id)) {
      if (accepted) result.friends.push(other);
      else result[sender === id ? "outgoing" : "incoming"].push({ accountId: other.accountId, onlineId: other.onlineId });
    }
    return result;
  }

  async function handle(req, res, route, id) {
    const method = req.method;
    if (route === "/me" && method === "GET") return json(res, 200, { user: user(id) });
    if (route === "/me" && method === "PATCH") {
      const about = stringField((await readJson(req)).aboutMe, 240, "bio");
      db.prepare("UPDATE users SET aboutMe=? WHERE accountId=?").run(about, id);
      broadcast(id);
      return json(res, 200, { user: user(id) });
    }
    if (route === "/presence" && method === "PUT") {
      const body = await readJson(req);
      const previous = user(id);
      const status = body.onlineStatus ?? previous.onlineStatus;
      const platform = body.platform ?? previous.platform;
      const titleId = body.playingTitleId ?? previous.playingTitleId;
      const titleName = stringField(body.playingTitleName ?? (titleId === previous.playingTitleId ? previous.playingTitleName : ""), 100, "game name");
      if (!["online", "away", "offline"].includes(status) || !["PC", "PS5", "PS4"].includes(platform) ||
          typeof titleId !== "string" || !/^[A-Z0-9_-]{0,32}$/.test(titleId)) {
        throw new HttpError(400, "Invalid status, platform or title ID.");
      }
      db.prepare("UPDATE users SET onlineStatus=?,platform=?,playingTitleId=?,playingTitleName=?,lastOnlineDate=? WHERE accountId=?")
        .run(status, platform, titleId, titleId ? titleName : "", now(), id);
      broadcast(id);
      return json(res, 200, { user: user(id) });
    }

    if (route === "/friends" && method === "GET") return json(res, 200, list(id));
    const match = route.match(/^\/friends\/(\d{1,20})(\/accept)?$/);
    let other = match?.[1];
    if (route === "/friends" && method === "POST") {
      const name = stringField((await readJson(req)).onlineId, 24, "online ID");
      other = db.prepare("SELECT accountId FROM users WHERE onlineId=?").get(name)?.accountId;
      if (!other) throw new HttpError(404, "No player has that online ID.");
      if (other === id) throw new HttpError(400, "Choose another player.");
      const added = db.prepare("INSERT OR IGNORE INTO relationships(sender, recipient) VALUES (?,?)").run(id, other);
      if (!added.changes) throw new HttpError(409, "You are already friends or have a pending request.");
    } else if (match?.[2] && method === "POST") {
      const accepted = db.prepare("UPDATE relationships SET accepted=1 WHERE sender=? AND recipient=? AND accepted=0").run(other, id);
      if (!accepted.changes) throw new HttpError(404, "No incoming request from that player.");
    } else if (match && !match[2] && method === "DELETE") {
      const removed = db.prepare("DELETE FROM relationships WHERE " + pair).run({ 1: id, 2: other });
      if (!removed.changes) throw new HttpError(404, "Friend or request not found.");
    } else {
      throw new HttpError(404, "Route not found.");
    }
    for (const accountId of [id, other]) notify(accountId, { type: "friends" });
    return json(res, 200, list(id));
  }
  return { user, connection, expire, list, handle };
}
