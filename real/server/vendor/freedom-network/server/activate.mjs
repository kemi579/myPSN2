// First activation of an imported passwordless profile. Supply its new password on stdin.
import path from "node:path";
import { openDatabase } from "./database.mjs";
import { hashPassword } from "./auth.mjs";
import { existsSync } from "node:fs";

const dir = process.env.FREEDOM_DATA_DIR || path.join(import.meta.dirname, "data");
const onlineId = process.argv[2];
if (!onlineId || process.stdin.isTTY || !existsSync(path.join(dir, "freedom.sqlite"))) {
  throw new Error("Choose a migrated online ID and pipe a new password on stdin. Check FREEDOM_DATA_DIR.");
}
let input = "";
for await (const chunk of process.stdin.setEncoding("utf8")) {
  input += chunk;
  if (input.length > 130) throw new Error("Password too long.");
}
const password = input.replace(/\r?\n$/, "");
if (/[\r\n]/.test(password)) throw new Error("Expected a single line.");
const hash = await hashPassword(password);
const db = openDatabase(dir);
try {
  const result = db.prepare("UPDATE users SET passwordHash=? WHERE onlineId=? AND passwordHash IS NULL").run(hash, onlineId);
  if (result.changes !== 1) throw new Error("This profile is already activated or does not exist.");
  console.log("Freedom profile activated.");
} finally { db.close(); }
