import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createFreedom } from "../server.mjs";

export async function startTestServer(t, options = {}) {
  const temp = await mkdtemp(path.join(tmpdir(), "freedom-test-"));
  const app = createFreedom({
    dataDir: path.join(temp, "data"), logDir: path.join(temp, "logs"),
    inviteCode: "", trustProxy: false, ...options,
  });
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  t.after(async () => {
    await app.close();
    await rm(temp, { recursive: true, force: true, maxRetries: 5 });
  });
  const origin = "http://127.0.0.1:" + app.server.address().port;
  return { ...app, origin, base: origin + "/freedom/api", logDir: path.join(temp, "logs") };
}
