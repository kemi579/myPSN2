import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createInviteCodes } from "../invite-codes.mjs";

const dataDir = process.env.FREEDOM_DATA_DIR;
if (!dataDir) throw new Error("Set FREEDOM_DATA_DIR to the account service data directory.");
const days = process.argv[2] === undefined ? 30 : Number(process.argv[2]);
const db = new DatabaseSync(path.join(dataDir, "freedom.sqlite"));
try {
  const issued = createInviteCodes(db).issue({ days });
  // The plaintext code appears only once here; the database stores its hash.
  process.stdout.write(`${issued.code}\n`);
} finally { db.close(); }
