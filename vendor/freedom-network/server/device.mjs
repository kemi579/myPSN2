import qrcode from "qrcode-generator";
import { randomBytes, randomInt } from "node:crypto";
import { HttpError, json, readJson } from "./http.mjs";

function qr(text) {
  const image = qrcode(0, "M");
  image.addData(text);
  image.make();
  return image.createSvgTag({ cellSize: 5, margin: 20, scalable: true });
}

export function deviceLinks({ auth, social, publicOrigin, consoleProvision }) {
  const byCode = new Map();
  const byToken = new Map();
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  function forget(entry) {
    byCode.delete(entry.code);
    byToken.delete(entry.deviceToken);
  }
  function expire() {
    for (const entry of byCode.values()) if (entry.expiresAt <= Date.now()) forget(entry);
  }
  const origin = req => publicOrigin || "http://127.0.0.1:" + req.socket.localPort;

  function start(req, res, { native = false } = {}) {
    auth.throttle(req);
    expire();
    if (byCode.size >= 512) throw new HttpError(503, "Linking is busy. Try again shortly.");
    const verificationUrl = origin(req) + "/link";
    let code;
    do {
      code = Array.from({ length: 8 }, () => alphabet[randomInt(alphabet.length)]).join("");
      code = code.slice(0, 4) + "-" + code.slice(4);
    } while (byCode.has(code));
    const deviceToken = randomBytes(32).toString("base64url");
    const expiresAt = Date.now() + 300000;
    const entry = { code, deviceToken, expiresAt, native };
    byCode.set(code, entry);
    byToken.set(deviceToken, entry);
    // The native client displays a code and has a 4096-byte response buffer.
    if (native) return json(res, 200, { code, deviceToken, expiresAt, verificationUrl });
    const svg = qr(verificationUrl + "#" + code);
    const qrUrl = "data:image/svg+xml;base64," + Buffer.from(svg).toString("base64");
    json(res, 200, { code, deviceToken, expiresAt, verificationUrl, qrUrl });
  }

  async function approve(req, res, accountId) {
    auth.throttle(req);
    const { code } = await readJson(req);
    const entry = typeof code === "string" && byCode.get(code.toUpperCase());
    if (!entry || entry.accountId || entry.expiresAt <= Date.now()) {
      throw new HttpError(410, "That code is invalid or expired. Request a new code on your TV.");
    }
    const onlineId = social.user(accountId)?.onlineId;
    if (entry.native && !/^[A-Za-z0-9_-]{3,16}$/.test(onlineId || "")) {
      throw new HttpError(400, "This online ID cannot link to a PS5. Use an ID with 3 to 16 letters, numbers, underscores or hyphens.");
    }
    entry.accountId = accountId;
    json(res, 200, { ok: true });
  }

  async function poll(req, res) {
    const { deviceToken } = await readJson(req);
    const entry = byToken.get(deviceToken);
    if (!entry || entry.expiresAt <= Date.now()) throw new HttpError(410, "Request a new sign-in code.");
    if (!entry.accountId) return json(res, 202, { pending: true });
    const npToken = entry.native ? consoleProvision.provision(entry.accountId) : undefined;
    const { token, expiresAt } = auth.issueSession(entry.accountId);
    forget(entry);
    json(res, 200, { token, npToken, expiresAt, user: social.user(entry.accountId) });
  }

  function partyQr(req, res) {
    res.writeHead(200, { "Content-Type": "image/svg+xml" });
    res.end(qr(origin(req) + "/freedom/#party"));
  }
  return { start, approve, poll, partyQr, expire };
}
