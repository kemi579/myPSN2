// Runs in the privileged NP backend. Only the account service can request a
// console bearer, and a live web session must name the same account.
import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { HttpError, json } from "./http.mjs";
import { provisionNpToken } from "./provision-np-token.mjs";

export function createConsoleProvisionBridge({ webDbPath, npDataDir,
    keyPath = "/etc/freedom/provision.key" }) {
  const key = readFileSync(keyPath, "utf8").trim();
  if (!/^[a-f0-9]{64}$/.test(key)) throw new Error("Invalid console provision key.");
  const expectedKey = Buffer.from(key);
  const web = new DatabaseSync(webDbPath, { readOnly: true });
  const lookup = web.prepare("SELECT s.accountId,u.onlineId FROM sessions s JOIN users u USING(accountId) WHERE s.tokenHash=? AND s.expiresAt>?");

  function handle(req, res) {
    if (req.method !== "POST") throw new HttpError(404, "Route not found.");
    const supplied = req.headers["x-freedom-provision-key"];
    const suppliedKey = typeof supplied === "string" ? Buffer.from(supplied) : Buffer.alloc(0);
    if (suppliedKey.length !== expectedKey.length ||
        !timingSafeEqual(suppliedKey, expectedKey)) throw new HttpError(404, "Route not found.");
    const bearer = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization || "");
    if (!bearer) throw new HttpError(401, "Sign in to Freedom.");
    const digest = createHash("sha256").update(bearer[1]).digest("hex");
    const account = lookup.get(digest, Date.now());
    if (!account) throw new HttpError(401, "Sign in to Freedom.");
    if (!/^[A-Za-z0-9_-]{3,16}$/.test(account.onlineId))
      throw new HttpError(400, "This Freedom ID cannot link to a PS5.");
    const issued = provisionNpToken(account.accountId, webDbPath, npDataDir,
                                   { rotate: false });
    json(res, 200, { accountId: issued.accountId, onlineId: issued.onlineId,
                     npToken: issued.token });
  }

  return { handle, close: () => web.close() };
}
