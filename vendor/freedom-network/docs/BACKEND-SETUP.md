# Set up your own Freedom backend

This guide starts a new, empty Freedom service using the public source. It does
not require the original operator's database, accounts, host or credentials.
Use the [console guide](CONSOLE-SETUP.md) for Freedom Sign In and the ELF, and
the [developer handover](DEVELOPER-HANDOVER.md) for incomplete features.

The examples use `server.example.invalid`, a deliberately nonfunctional reserved
hostname. Replace it with a domain you control. The source is a research snapshot;
a healthy backend alone does not establish complete native console compatibility.

## 1. Understand the service layout

Run **one Node process** for the account API, native compatibility routes, party
state and native voice relay. Start `server/server.mjs`; `npshell.mjs` is a module
loaded by that entry, not a separate server command.

| Address/path | Purpose |
| --- | --- |
| `127.0.0.1:9443` | Default private HTTP listener |
| `/freedom/` | Companion web UI; include the trailing slash |
| `/freedom/console/` | Earlier TV/browser interface |
| `/freedom/health` | Basic process health and invitation-policy flag |
| `/freedom/api/*` | Account, device linking, social and companion save APIs |
| `/np/*`, `/api/*`, other native paths | Console compatibility handlers |
| `/freedom/events` | Companion signaling and social WebSocket |
| `/freedom/voice` | Diagnostic native audio rooms |
| `/freedom/voice/party` | Party-authorized native voice WebSocket |

All those paths must reach the same process for this setup. Do not enable a
multi-worker process manager or distribute them across independent instances:
part of the party, presence and socket state lives in memory. The experimental
Go/Pion bridge is separate and is not required by the active FV01 voice path.

The older `deploy/stage.sh`, `deploy/publish.sh`, `deploy/freedom.service` and
port-9444 proxy fragments describe a historical split deployment. They assume
an existing legacy database and runtime layout. For a fresh install, use the
new `deploy/examples/` files and the steps below instead.

## 2. Start locally first

Install Node.js **24 or newer**, npm, and Python 3 for the release privacy check.
Run these commands from the extracted source root:

```sh
node --version
python tools/check_release_privacy.py
npm ci --prefix server --ignore-scripts
npm test --prefix server
```

The privacy checker expects a clean source export and will flag generated
dependency/build directories if run after installation. Use it on the clean
publication copy. The tests create synthetic users and temporary storage. One fixture integration
test is skipped because a console-derived envelope is deliberately omitted.
The startup message about a missing URL manifest is expected in this snapshot;
see [private inputs](../server/PRIVATE-INPUTS.md).

For an isolated local HTTP test, `npm start --prefix server` is sufficient if
you have not set production environment variables. Open
`http://127.0.0.1:9443/freedom/` and check
`http://127.0.0.1:9443/freedom/health`. With an empty master invitation value,
development registration is open. Keep this test listener local.

For explicit settings, copy `server/.env.example` to ignored `server/.env`.
Leave `FREEDOM_ORIGIN` empty for local HTTP development. From `server/`, run:

```sh
node --env-file=.env server.mjs
```

Node's [`--env-file` option](https://nodejs.org/api/cli.html#--env-filefile)
loads the file explicitly. `npm start` does not implicitly load `.env` in this
project. Relative storage paths resolve from the process working directory.

On first startup, the server creates the data directory, `freedom.sqlite`, and
its schema. A fresh installation starts without users. Register your own test
account through the companion UI; an online ID usable by the console is 3–16
letters, numbers, underscores or hyphens, and passwords are 10–128 characters.
There is no email verification or email password-reset service in this snapshot.

## 3. Configure a persistent host

On a Linux server, place the source at `/opt/freedom-source` and install its Node
dependencies there. Install Node 24+ using your normal trusted installation
method. The systemd example assumes `/usr/bin/node`; adjust `ExecStart` if
`command -v node` reports another location.

Create a dedicated `freedom` system user and these directories on a new host:

```sh
sudo useradd --system --user-group --home-dir /var/lib/freedom --shell /usr/sbin/nologin freedom
sudo install -d -m 0700 -o freedom -g freedom /var/lib/freedom /var/log/freedom
sudo install -d -m 0700 /etc/freedom
```

If the user or directories already exist, review and reuse them. The service
needs read access to the source and write access to its data/log directories;
it does not need to run as root.

Create `/etc/freedom/service.env` privately with mode `0600`, owned by root.
The systemd manager reads it. Configure:

```dotenv
NODE_ENV=production
FREEDOM_PORT=9443
FREEDOM_ORIGIN=https://server.example.invalid
FREEDOM_DATA_DIR=/var/lib/freedom
FREEDOM_LOG_DIR=/var/log/freedom
FREEDOM_TRUST_PROXY=1
FREEDOM_INVITE_CODE=
FREEDOM_PROVISION_BRIDGE=0
FREEDOM_PUSH2_DIAGNOSTIC=0
FREEDOM_NP_WS_DIAGNOSTIC=0
FREEDOM_SAVE_MAX_BYTES=268435456
FREEDOM_SAVE_QUOTA_BYTES=1073741824
```

Fill `FREEDOM_INVITE_CODE` with a fresh random master invitation value generated
locally, for example using `openssl rand -hex 32`. Production startup refuses
an empty value. This is a reusable operator secret; issue short single-use
codes to users instead of sharing the master. Never commit `service.env`.

`FREEDOM_ORIGIN` must be an HTTPS origin without a trailing slash. It controls
generated device-link URLs. **It does not replace the native endpoint hostname:**
edit `F_HOST` in `server/npshell.mjs` to the same public hostname, without a
scheme or path. Client-side placeholders also need configuration when preparing
the console client. Search for `server.example.invalid` and the reserved example
IP addresses; the console guide explains the remaining build constraints.

The save limits above describe the existing raw-file API: 256 MiB per file and
1 GiB per account. They do not enable the unfinished native Settings save flow.

Install the new service example after reviewing its paths:

```sh
sudo install -m 0644 deploy/examples/freedom-single.service /etc/systemd/system/freedom.service
sudo systemctl daemon-reload
sudo systemctl enable --now freedom.service
sudo systemctl status freedom.service
curl --fail http://127.0.0.1:9443/freedom/health
```

Health should report `ok: true` and, in this production setup,
`inviteRequired: true`. Service errors are visible through
`sudo journalctl -u freedom.service`. A 200 health response checks the Node
service, not every console feature.

## 4. Add HTTPS and WebSocket proxying

Point your own public hostname at your server and obtain a valid TLS certificate
for that hostname through your normal certificate-management process. Keep the
Node port bound to loopback. Allow public HTTPS to the reverse proxy; use port
80 only if your certificate issuance/renewal or redirect setup requires it.

`deploy/examples/nginx-single.conf` is an example for an Nginx `http` context,
such as a site file included from that context. Replace its server name and
certificate paths. Its `map` directive belongs outside the `server` blocks.
It forwards all application routes to port 9443 and blocks the internal
provisioning API from public access.

The proxy must preserve `Host`, overwrite `X-Real-IP` from the actual peer, and
forward WebSocket upgrade headers. This follows Nginx's documented
[WebSocket proxy requirements](https://nginx.org/en/docs/http/websocket.html).
Set `FREEDOM_TRUST_PROXY=1` only when requests pass through that trusted proxy.
The example permits 256 MiB requests to match the raw-save file limit.

After installing the reviewed configuration and certificate:

```sh
sudo nginx -t
sudo systemctl reload nginx
curl --fail https://server.example.invalid/freedom/health
```

Substitute your real host in that command. Issue two invitation codes using
section 5 first, then open `/freedom/` in a browser, create two local test
accounts, and verify sign-in, friend requests and socket
connections. Do not expose `/internal/freedom-console-provision`; the one-process
setup already provisions native credentials during console login/registration.

## 5. Issue invitation codes

Start the service once so its database exists. On the Linux service layout above:

```sh
sudo -u freedom env FREEDOM_DATA_DIR=/var/lib/freedom /usr/bin/node /opt/freedom-source/server/tools/create-invite.mjs 30
```

This issues an eight-character single-use code valid for 30 days. The argument
must be 1–90 days. The code is printed once; only its hash is stored. Share the
code privately with the intended tester. This command needs the data directory,
not access to the root-only service environment file.

For local development, from `server/` use:

```sh
node --env-file=.env tools/create-invite.mjs 30
```

Keep `FREEDOM_DATA_DIR` pointed at the same database used by the running server.
Account creation and native credential issuance happen through the normal API;
there is no need to copy another operator's account files or edit rows by hand.

## 6. Optional companion WebRTC infrastructure

Browser voice signaling uses `server/realtime.mjs`. You can configure
`FREEDOM_STUN_URLS` and `FREEDOM_TURN_URLS` as comma-separated URLs. TURN also
requires a new `FREEDOM_TURN_SECRET` matching your TURN server's shared-secret
authentication configuration. See the existing `deploy/turnserver.conf.in`
as a template, not a configured service.

TURN for the browser companion and the native FV01 WebSocket relay are different
transports. TURN settings do not complete or validate the native two-console
voice path. The latter still needs the hardware tests in the handover.

## 7. Persistence, updates and troubleshooting

Back up the **entire** data directory: the SQLite database, token bindings,
party snapshot and save blobs belong together. Stop the service before a plain
filesystem copy, or use a deliberate SQLite-consistent backup procedure; copying
only the main database during WAL activity can miss committed state. Keep all
backups, logs and generated credentials outside the source repository.

For an update, stop the service, make a private backup, stage the new source,
install locked dependencies, run tests, then restart and check health. Never
replace a populated data directory with development fixtures.

| Symptom | Check |
| --- | --- |
| Production exits immediately | Missing master invite, invalid HTTPS origin, Node version, directory permissions |
| Invite tool cannot open database | Service has not initialized it, or `FREEDOM_DATA_DIR` differs |
| Links or avatars point at example host | `FREEDOM_ORIGIN`, separate `F_HOST`, or client endpoint placeholders remain |
| Browser socket fails or closes | Proxy upgrade headers, preserved Host/Origin, same Node instance, TLS certificate |
| Party is visible but audio absent | Bound credential, membership, exact native socket route, resident audio worker; two-console audio remains unverified |
| Upload fails above 64 MiB | A historical proxy fragment may still impose its old 64 MiB limit |
| Native party config endpoint fails | The deliberately omitted envelope input is absent; see PRIVATE-INPUTS.md |
| Native Settings says it cannot calculate space | Known unfinished capacity discovery; do not interpret health as save readiness |

This guide documents a clean deployment layout derived from the code. The new
Nginx/systemd examples have not been installed on a fresh production machine as
part of source publication; validate them in your environment before use.
