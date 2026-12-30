import path from "node:path";

export function loadConfig(env = process.env) {
  const dataDir = path.resolve(env.FREEDOM_DATA_DIR || "./data");
  const logDir = path.resolve(env.FREEDOM_LOG_DIR || "./logs");
  return {
    host: env.MYPSN_HOST || "0.0.0.0",
    port: Number(env.MYPSN_PORT || env.FREEDOM_PORT || 9443),
    name: env.MYPSN_NAME || "myPSN2",
    region: env.MYPSN_REGION || "local",
    // Console-facing hostname the native title and the resident payload are built with.
    hostName: (env.FREEDOM_HOST || "").trim(),
    consoleTitleId: (env.MYPSN2_TITLE_ID || "PPSA93939").trim(),
    dataDir,
    logDir,
    inviteCode: (env.FREEDOM_INVITE_CODE || "").trim(),
    trustProxy: env.FREEDOM_TRUST_PROXY === "1",
    publicOrigin: env.FREEDOM_ORIGIN || "",
    nodeEnv: env.NODE_ENV || "development",
    inviteRequired: Boolean((env.FREEDOM_INVITE_CODE || "").trim()) || env.NODE_ENV === "production",
    provisionBridge: env.FREEDOM_PROVISION_BRIDGE === "1"
      ? { webDbPath: env.FREEDOM_WEB_DB_PATH, keyPath: env.FREEDOM_PROVISION_KEY_PATH }
      : null,
  };
}
