# PS5 Account Tools — myPSN2 fork

**Clean slate (2027-01-02):** this repository root *is* the MangoScango
myPSN2 fork (Makefile/src/assets at the top level) — the component we keep
extending. Everything else was removed from this branch; the legacy
server/resident tree survives only in git history (commit `4c37460` and
parents) until it is brought back.

A fork of [MangoScango/ps5-account-tools](https://github.com/MangoScango/ps5-account-tools)
(GPL-3.0, see `LICENSE` — this component is licensed under GPL-3.0 as a whole;
see `NOTICE.md` for the boundary with the rest of this repository).

Everything upstream works unchanged: offline activation, NP fake sign-in/out,
account-id display (hex / Chiaki base64 / pxplay decimal), avatar upload.
Confirmed by the operator on firmware 14.40 (activation, signed-in badges,
avatar applied, fake sign-in survives reboot).

## myPSN2 additions (this fork only, `assets/index.html`)

The web UI gains a **“myPSN2 link”** panel. It does not add any console-side
network client: the browser you open the UI in talks to your myPSN2 server
on the LAN, and the payload only receives the resulting values through its
existing APIs.

- **Server URL + online ID fields** (persisted in `localStorage`).
  Server URL is your PC running myPSN2, e.g. `http://192.168.0.10:9443`
  (printed by `start-server.bat` in this repo).
- **Check server** — `GET /freedom/health`; shows network name, account
  count and the `activatorUrl` hint the server derived from the console’s
  own connection.
- **Use Freedom ID / Compare Freedom ID** (per account card) —
  `GET /mypsn2/activator/account?onlineId=…` returns the Account ID the
  myPSN2 server issued that online ID at sign-in. On a not-activated
  account it fills the existing *Custom Account ID* field; on an activated
  account it compares and tells you whether the console ID already matches.
  Activation itself is the upstream flow with that ID
  (`/api/accounts/activate?accountId=…`).
- **Avatar from myPSN2** — downloads the profile avatar image from
  `GET /mypsn2/activator/avatar?onlineId=…` and pushes it through the
  upstream upload + apply endpoints, so the console avatar matches the
  myPSN2 profile.

No C sources were changed for these additions; only `assets/index.html`
(UI/JS) and the output binary name in the `Makefile`
(`mangoscango-mypsn2.elf`).

## Build

Uses the pinned PS5 payload SDK (`dfcd88c5…`, same as the rest of myPSN2).
The fork links `libmicrohttpd` and `sqlite3` from the SDK homebrew prefix;
the source-built SDK does not ship them, so they are built first (CI does
exactly this — see the workflow): libmicrohttpd 1.0.1 via the
ps5-payload-dev/websrv `libmicrohttpd.sh` recipe, sqlite3 3.46.1
amalgamation with the elf-arsenal read-only OMIT profile.

```sh
PS5_PAYLOAD_SDK=/path/to/sdk make
# -> ./mangoscango-mypsn2.elf
```

CI: `.github/workflows/build-mangoscango-fork.yml` in this repo
builds this directory and uploads the ELF as an artifact.

## Use in the myPSN2 chain

1. Inject this ELF (replaces stock `ps5-account-tools-v1.4.elf`).
2. Open `http://<PS5-IP>:6770/` in a PC/phone browser.
3. In the myPSN2 panel: server URL = your PC (`http://<PC-IP>:9443`),
   online ID = the name you signed in with in the myPSN2 Sign In title.
4. **Check server** → “Use Freedom ID” on the target account → **Activate**
   → **Sign in**.
5. Reboot, inject the preactivation Freedom ELF, reboot again into the
   resident (see `docs/PORT-14.40.md` in this repo).

Upstream Remote Play note still applies: if PSN access is not blocked, the
OS may notice the fake sign-in and lock settings; block PSN (e.g. nanoDNS)
or rely on the Freedom resident’s host sweep after injection.

## Companion server

[`server/`](server/) is the myPSN2 server built from scratch for this fork
(zero dependencies, Node >= 22.5): account registration (persistent Account
IDs for the panel's activator), presence, and rooms. Run it on the PC that
hosts the LAN and point the panel at it:

```sh
node server/server.mjs   # http://<pc-ip>:9443 (server/start-server.bat on Windows)
```
