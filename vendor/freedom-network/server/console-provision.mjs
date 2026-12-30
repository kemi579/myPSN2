import path from "node:path";
import { provisionNpToken } from "./provision-np-token.mjs";

export function createConsoleProvision({ dataDir }) {
  function provision(accountId) {
    // Import the approved web identity and accepted friendships into the native
    // database before issuing its bearer. A phone-linked console may have more
    // than one device, so phone approval adds a credential without revoking the
    // account's other consoles. Explicit revocation remains a separate action.
    return provisionNpToken(accountId, path.join(dataDir, "freedom.sqlite"), dataDir, {
      rotate: false,
    }).token;
  }

  return { provision };
}
