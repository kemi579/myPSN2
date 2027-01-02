import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { chmodSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

function openExisting(file, readOnly = false) {
  if (!existsSync(file)) throw new Error(`Database does not exist: ${file}`);
  return new DatabaseSync(file, { readOnly });
}

// Imports one linked web account and its accepted friendships into the old NP
// database, then issues a 15-character token for the console's account.cfg.
export function provisionNpToken(accountId, webDbPath, npDataDir, { rotate = true } = {}) {
  if (!/^\d{1,20}$/.test(accountId || "")) throw new Error("Expected a numeric account ID.");
  const npDbPath = path.join(npDataDir, "freedom.sqlite");
  const web = openExisting(webDbPath, true);
  let np;
  try {
    np = openExisting(npDbPath);
    np.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000; BEGIN IMMEDIATE");
    let user;
    try {
      user = web.prepare("SELECT accountId,onlineId,aboutMe,onlineStatus,lastOnlineDate FROM users WHERE accountId=?").get(accountId);
      if (!user) throw new Error("Account not found in the web database.");
      if (!/^[A-Za-z0-9_-]{3,16}$/.test(user.onlineId || "")) {
        throw new Error("Online ID must be 3 to 16 letters, numbers, underscores or hyphens for PS5 provisioning.");
      }
      const existing = np.prepare("SELECT accountId FROM users WHERE accountId=?").get(accountId);
      if (existing) {
        np.prepare("UPDATE users SET onlineId=? WHERE accountId=?").run(user.onlineId, accountId);
      } else {
        np.prepare("INSERT INTO users(accountId,onlineId,aboutMe,onlineStatus,platform,lastOnlineDate) VALUES (?,?,?,?,?,?)")
          .run(accountId, user.onlineId, user.aboutMe, user.onlineStatus, "PS5", user.lastOnlineDate);
      }
      const friends = web.prepare("SELECT sender,recipient FROM relationships WHERE accepted=1 AND (sender=? OR recipient=?)")
        .all(accountId, accountId);
      for (const relation of friends) {
        const other = relation.sender === accountId ? relation.recipient : relation.sender;
        if (!np.prepare("SELECT 1 FROM users WHERE accountId=?").get(other)) continue;
        const updated = np.prepare("UPDATE relationships SET accepted=1 WHERE (sender=? AND recipient=?) OR (sender=? AND recipient=?)")
          .run(accountId, other, other, accountId);
        if (!updated.changes) {
          np.prepare("INSERT INTO relationships(sender,recipient,accepted) VALUES (?,?,1)")
            .run(relation.sender, relation.recipient);
        }
      }
      np.exec("COMMIT");
    } catch (err) {
      np.exec("ROLLBACK");
      throw err;
    }

    const token = crypto.randomBytes(11).toString("base64url"); // 88 random bits, exactly 15 characters
    const digest = crypto.createHash("sha256").update(token).digest("hex");
    const file = path.join(npDataDir, "np_token_bindings.json");
    const parsed = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { tokens: {} };
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) ||
        !parsed.tokens || typeof parsed.tokens !== "object" || Array.isArray(parsed.tokens)) {
      throw new Error("Invalid NP token binding file.");
    }
    if (rotate) for (const [key, value] of Object.entries(parsed.tokens)) {
      if (value === accountId) delete parsed.tokens[key]; // rotate prior credential
    }
    parsed.tokens[digest] = accountId;
    const temporary = `${file}.${process.pid}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify(parsed), { mode: 0o600, flag: "wx" });
      renameSync(temporary, file);
      chmodSync(file, 0o600);
    } catch (err) {
      rmSync(temporary, { force: true });
      throw err;
    }
    return { accountId, onlineId: user.onlineId, token };
  } finally {
    np?.close();
    web.close();
  }
}

if (import.meta.main) {
  const [accountId, webDbPath, npDataDir] = process.argv.slice(2);
  if (!accountId || !webDbPath || !npDataDir) {
    console.error("Usage: node provision-np-token.mjs ACCOUNT_ID WEB_SQLITE NP_DATA_DIR");
    process.exitCode = 2;
  } else {
    try {
      const issued = provisionNpToken(accountId, webDbPath, npDataDir);
      // Treat stdout as a secret. Put this complete line in the PS5's
      // /data/freedom/account.cfg; the server stores only its token hash.
      process.stdout.write(`${issued.accountId} ${issued.onlineId} ${issued.token}\n`);
    } catch (err) {
      console.error(err.message);
      process.exitCode = 1;
    }
  }
}
