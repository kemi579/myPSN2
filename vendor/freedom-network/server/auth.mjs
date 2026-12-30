import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { HttpError, readJson, stringField } from "./http.mjs";
import { createInviteCodes } from "./invite-codes.mjs";

const derive = promisify(scrypt);
const digest = value => createHash("sha256").update(value).digest();
const dummy = randomBytes(16).toString("hex") + ":" + "0".repeat(64);
const lifetime = 7 * 24 * 3600 * 1000;

export async function hashPassword(password, salt = randomBytes(16).toString("hex")) {
  if (typeof password !== "string" || password.length < 10 || password.length > 128) {
    throw new HttpError(400, "Use a password with 10 to 128 characters.");
  }
  const hash = await derive(password, salt, 32, { N: 32768, r: 8, p: 3, maxmem: 48 * 1024 * 1024 });
  return salt + ":" + hash.toString("hex");
}

export function createAuth({ db, inviteCode, trustProxy }) {
  const invites = createInviteCodes(db, inviteCode);
  const attempts = new Map();
  let pending = 0;
  const session = db.prepare(
    "SELECT s.accountId, u.onlineId, s.tokenHash, s.expiresAt FROM sessions s JOIN users u USING(accountId) WHERE tokenHash=? AND expiresAt>?"
  );
  function authenticate(token) {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
    return session.get(digest(token).toString("hex"), Date.now()) || null;
  }

  function throttle(req) {
    const key = (trustProxy && req.headers["x-real-ip"]) || req.socket.remoteAddress;
    const now = Date.now();
    const limit = attempts.get(key);
    if (!limit || limit.until <= now) {
      if (attempts.size >= 10000) attempts.delete(attempts.keys().next().value);
      attempts.set(key, { count: 1, until: now + 60000 });
    } else if (++limit.count > 20) {
      throw new HttpError(429, "Too many attempts. Try again in a minute.");
    }
  }

  async function verifyCredentials(req, register) {
    throttle(req);
    const body = await readJson(req);
    const inviteHash = register ? invites.verify(body.inviteCode) : null;
    const onlineId = stringField(body.onlineId, 24, "online ID");
    if (register && !/^[A-Za-z0-9_-]{3,16}$/.test(onlineId)) {
      throw new HttpError(400, "Use 3 to 16 letters, numbers, underscores or hyphens for your online ID.");
    }
    if (!register && !/^[A-Za-z0-9_-]{3,24}$/.test(onlineId)) {
      throw new HttpError(400, "Use 3 to 24 letters, numbers, underscores or hyphens for your online ID.");
    }
    if (pending >= 8) throw new HttpError(503, "Sign-in is busy. Please try again.");
    pending++;
    try {
      let accountId;
      if (register) {
        const passwordHash = await hashPassword(body.password);
        accountId = (1000000000000000000n + randomBytes(8).readBigUInt64BE() % 8000000000000000000n).toString();
        db.exec("BEGIN IMMEDIATE");
        try {
          const result = db.prepare("INSERT INTO users (accountId,onlineId,passwordHash,lastOnlineDate) VALUES (?,?,?,?) ON CONFLICT(onlineId) DO NOTHING")
            .run(accountId, onlineId, passwordHash, new Date().toISOString());
          if (!result.changes) throw new HttpError(409, "That online ID is already in use.");
          invites.consumeVerified(inviteHash);
          db.exec("COMMIT");
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      } else {
        const user = db.prepare("SELECT accountId,passwordHash FROM users WHERE onlineId=?").get(onlineId);
        const stored = user?.passwordHash || dummy;
        const actual = await hashPassword(body.password, stored.split(":")[0]);
        if (!timingSafeEqual(Buffer.from(stored), Buffer.from(actual)) || !user?.passwordHash) {
          throw new HttpError(401, "Incorrect online ID or password.");
        }
        accountId = user.accountId;
      }
      return accountId;
    } finally {
      pending--;
    }
  }
  function issueSession(accountId) {
    const token = randomBytes(32).toString("base64url");
    const expiresAt = Date.now() + lifetime;
    db.prepare("DELETE FROM sessions WHERE expiresAt<=?").run(Date.now());
    db.prepare("INSERT INTO sessions VALUES(?,?,?)").run(digest(token).toString("hex"), accountId, expiresAt);
    return { token, accountId, expiresAt };
  }
  return { authenticate, verifyCredentials, issueSession, throttle };
}
