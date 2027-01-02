import { createHash, randomInt, timingSafeEqual } from "node:crypto";
import { HttpError } from "./http.mjs";

const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const digest = text => createHash("sha256").update(text).digest("hex");

export function createInviteCodes(db, masterCode = "") {
  db.exec(`CREATE TABLE IF NOT EXISTS invite_codes (
    codeHash TEXT PRIMARY KEY,
    expiresAt INTEGER NOT NULL
  ) STRICT`);
  const lookup = db.prepare("SELECT expiresAt FROM invite_codes WHERE codeHash=?");
  const consume = db.prepare("DELETE FROM invite_codes WHERE codeHash=? AND expiresAt>?");
  const insert = db.prepare("INSERT OR IGNORE INTO invite_codes(codeHash,expiresAt) VALUES(?,?)");

  function verify(value) {
    if (!masterCode && (value === undefined || value === "")) return null;
    if (typeof value !== "string") throw new HttpError(403, "Enter a valid invitation code.");
    const entered = value.trim();
    if (masterCode && timingSafeEqual(Buffer.from(digest(entered)), Buffer.from(digest(masterCode))))
      return null;
    const code = entered.toUpperCase().replace(/-/g, "");
    if (code.length !== 8 || [...code].some(letter => !alphabet.includes(letter)))
      throw new HttpError(403, "Enter a valid invitation code.");
    const hash = digest(code);
    if ((lookup.get(hash)?.expiresAt ?? 0) <= Date.now())
      throw new HttpError(403, "Invitation code expired or already used.");
    return hash;
  }

  function consumeVerified(hash) {
    if (hash !== null && !consume.run(hash, Date.now()).changes)
      throw new HttpError(403, "Invitation code expired or already used.");
  }

  function issue({ days = 30 } = {}) {
    if (!Number.isInteger(days) || days < 1 || days > 90) throw new Error("Invite expiry must be 1-90 days.");
    const expiresAt = Date.now() + days * 86400000;
    for (let attempt = 0; attempt < 10; ++attempt) {
      const code = Array.from({ length: 8 }, () => alphabet[randomInt(alphabet.length)]).join("");
      if (insert.run(digest(code), expiresAt).changes) return { code, expiresAt };
    }
    throw new Error("Could not generate a unique invite code.");
  }

  return { verify, consumeVerified, issue };
}
