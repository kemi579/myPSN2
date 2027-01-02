// myPSN2 entry point: composes the Freedom core with the myPSN2 product layer.
import { createFreedom } from "../vendor/freedom-network/server/server.mjs";
import { loadConfig } from "./config.mjs";
import { openOrgStore } from "./orgs.mjs";
import { createMyPsnExtension } from "./extension.mjs";

export function createMyPsn({ config: configOverride = {}, freedom = {}, orgs: orgsOverride = null } = {}) {
  const config = { ...loadConfig(), ...configOverride };
  const orgs = orgsOverride || openOrgStore(config.dataDir);
  const extension = createMyPsnExtension({ config, orgs });
  const app = createFreedom({
    dataDir: config.dataDir,
    logDir: config.logDir,
    inviteCode: config.inviteCode,
    trustProxy: config.trustProxy,
    publicOrigin: config.publicOrigin,
    provisionBridge: config.provisionBridge,
    extension,
    ...freedom,
  });
  return {
    ...app,
    config,
    orgs,
    async close() {
      await app.close();
      orgs.close();
    },
  };
}

if (import.meta.main) {
  const app = createMyPsn();
  app.server.listen(app.config.port, app.config.host, () => {
    const addr = app.server.address();
    console.log(`myPSN2 listening on http://${app.config.host}:${addr.port}/mypsn/`);
    console.log(`Companion: /freedom/  |  Health: /mypsn/health  |  Data: ${app.config.dataDir}`);
  });
  for (const signal of ["SIGTERM", "SIGINT"]) {
    process.once(signal, () => app.close().then(() => process.exit(0)));
  }
}
