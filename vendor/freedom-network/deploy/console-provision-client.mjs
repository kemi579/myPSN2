// Runs in the unprivileged web account service. It never handles the NP token
// binding file directly; the NP backend validates the newly issued web session.
import { readFileSync } from "node:fs";
import { HttpError } from "./http.mjs";

export function createConsoleProvisionClient({ keyPath = "/etc/freedom/provision.key",
    url = "http://127.0.0.1:9443/internal/freedom-console-provision" } = {}) {
  const key = readFileSync(keyPath, "utf8").trim();
  if (!/^[a-f0-9]{64}$/.test(key)) throw new Error("Invalid console provision key.");
  return async function provision(token) {
    let response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`,
                   "X-Freedom-Provision-Key": key },
        signal: AbortSignal.timeout(15000),
      });
    } catch {
      throw new HttpError(503, "Console linking is unavailable. Sign in again later.");
    }
    if (!response.ok) throw new HttpError(503, "Console linking is unavailable. Sign in again later.");
    let value;
    try { value = await response.json(); }
    catch { throw new HttpError(503, "Console linking returned an invalid response."); }
    if (!/^\d{1,20}$/.test(value.accountId || "") ||
        !/^[A-Za-z0-9_-]{3,16}$/.test(value.onlineId || "") ||
        !/^[A-Za-z0-9_-]{15}$/.test(value.npToken || ""))
      throw new HttpError(503, "Console linking returned an invalid response.");
    return value;
  };
}
