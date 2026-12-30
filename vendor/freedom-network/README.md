# Freedom Network

Freedom is an experimental, self-hosted social backend and native client project for a jailbroken PS5. It connects selected console social interfaces to Freedom accounts and services. The source is being shared so other developers can continue the work.

This is a development snapshot, not a finished service or a ready-to-install community release. Friends, profile display, account linking, and parts of party management have been exercised on one console. Two-console voice and native Settings cloud saves remain unfinished. Firmware-specific work was performed on **13.60**; other firmware versions are not supported by the current client.

This public copy contains placeholders for deployment configuration. It does not provide a hosted service, accounts, invitation codes, credentials, console dumps, or a preconfigured ELF. Use your own infrastructure and test accounts. The original private handoff and operational history are intentionally not included.

## Start here

1. [Backend setup](docs/BACKEND-SETUP.md): fresh database, configuration, HTTPS/WSS, invitations, service management and backups.
2. [Freedom Sign In and console setup](docs/CONSOLE-SETUP.md): native title assets/build, installation boundaries, login storage, unified ELF and activation/reboot flow.
3. [Developer handover](docs/DEVELOPER-HANDOVER.md): source map, discoveries, previous approaches, known problems and continuation tests.
4. [Protocol notes](docs/PROTOCOL-NOTES.md): account/social shapes, party lifecycle, FV01 audio and native cloud-save transactions.
5. [Release audit](docs/RELEASE-AUDIT.md): what was removed, why, and how this copy was checked.

## What works, and what remains

| Area | Evidence from development | Remaining work |
| --- | --- | --- |
| Freedom accounts | Native sign-in and registration succeeded, including a short invitation code. | Finish distributable packaging and improve recovery and setup guidance. Email verification and forgotten-password email were not implemented. |
| Persistent login | The app saves credentials for the foreground local user; the unified ELF imports them and can resume after a reboot. The owner repeated the setup flow on multiple local users. | Remove the requirement to leave the sign-in app running during the first import; verify long-term session expiry and revocation UX. |
| Built-in Friends | List, names, avatars, profile cards, online status, and player search were observed working against Freedom. | Test between independent consoles and more account states; audit remaining fallback responses. |
| Native parties | Creation, invitations, discovery, membership persistence, and cleanup have server implementations and tests. | Validate the latest lifecycle changes on real consoles, including leave, disconnect, rejoin, and daemon restart. |
| Native voice | Single-console experiments demonstrated microphone capture, native playback, and an audible authenticated server echo. An integrated voice candidate builds and runs its discovery worker. | **Two physical consoles have not completed an audible full-duplex call.** The latest recovery changes still need hardware tests. |
| Companion saves | Authenticated file upload/download APIs and synthetic transfer tests exist. | This is not proof that a native game save can be restored correctly. |
| Native Settings cloud saves | The subscription check now lets the console reach its upload screen. Local transaction, multipart, account-isolation, and integrity tests pass for candidate modules. | The screen still cannot calculate cloud capacity. Native upload/restore has not been completed, and the new transaction adapters are not mounted in the running server entry point. |
| Scale | An isolated loopback relay test exercised multiple rooms and synthetic peers. | There has been no production-scale or thousands-of-users validation. Codec, bandwidth, quotas, observability, and operations need work. |

## Source layout

| Directory | Purpose |
| --- | --- |
| `server/` | Node HTTP server, SQLite account/social data, native API compatibility routes, signaling, voice relay, save storage, and tests. |
| `client-elf/` | Unified console entry, activation and credential handoff, resident client, native voice integration, and older diagnostics. |
| `client-native/` | Native Freedom Sign In home-screen title, controller keyboard, account HTTP client, renderer, and build tooling. |
| `client-rnps/` | Earlier built-in account-screen experiments and mocked form tests; retained for research, not the current sign-in route. |
| `pc-companion/` | Browser companion, account/device-link UI, social UI, and browser voice client. |
| `console/` | TV-oriented browser interface and the earlier standalone browser-launcher experiment. |
| `media-bridge/` | Separate experimental Go/Pion WebRTC relay; it is not the active native FV01 voice path. |
| `deploy/` | Example deployment and provisioning scripts. Configure them for your own host before use. |
| `tools/`, `test/` | Development utilities and host-side checks. Some diagnostics require separately obtained console data. |
| `docs/` | Technical notes, protocol observations, and component documentation where retained in this release. |

There are multiple generations of experiments in the tree. The active client direction is `client-elf/freedom_community.c`, built by `client-elf/build_community.sh`. The older `freedom.c` resident is included by that entry. A standalone probe or browser launcher is not a replacement for the unified client. The [protocol notes](docs/PROTOCOL-NOTES.md) preserve useful API shapes and wire-format discoveries without the private investigation history.

## Architecture

The Node service owns Freedom account identity, friendships, party membership, and authorization. `server/npshell.mjs` supplies the console-facing response shapes. `server/realtime.mjs` handles companion signaling and social events. `server/voice-relay.mjs` implements Freedom's native audio relay and separate diagnostic rooms.

The native Sign In title authenticates directly to the Freedom account API. It receives a web session plus a separate console credential. Credentials belong to the current local console user; the local user's identifier selects a private directory instead of a single global account file.

The unified ELF first imports that user's account, performs the local activation step when needed, and asks for a reboot. Running the same ELF after reboot starts the resident social client. It uses an advisory lock to prevent duplicate resident workers and stops when a different local user becomes active. The current design still needs the native title installed separately.

The console-facing party API and the native voice WebSocket must reach the **same Node process**. Their membership checks share live state. Sending the voice route to a second process with a different party store will break authorization and immediate cleanup even if both processes use similar configuration.

A historical deployment used separate account/web and native API services. The provisioning bridge supports that split by validating an account session before importing the identity and issuing its console credential. A new deployment should decide its service layout explicitly instead of copying that history unchanged.

## Native sign-in discoveries

Directly redirecting the built-in Add User/Get Started flow did not produce a reliable Freedom login flow. Label and route experiments were useful for investigation, but they are not the supported onboarding path in this snapshot. The working direction is a separate native home-screen title after a local user exists.

The title uses its own controller keyboard. The attempted native keyboard dialog was not reliable in the tested launch context. Controller navigation and text entry in the custom keyboard were observed working.

A normally launched title cannot assume that the payload's `/data` directory is visible inside its sandbox. Persistent app storage uses `/download0/freedom/users/<local-user-id>/`. While the title is running, the unified ELF reads the mounted download storage and copies the validated credentials into `/data/freedom/users/<local-user-id>/`. Closing the title before the first import can remove the mount needed by the ELF.

The tested flow is:

1. Create or select a local console user.
2. Open the native Freedom Sign In title and sign in or create a Freedom account.
3. Leave that title running while loading the unified ELF for the first import.
4. Follow the activation notification and reboot if requested.
5. Jailbreak again, select the same local user, and run the same unified ELF to start the resident client.

The title can take a long time to present its first page. Returning briefly to the home screen and then to the app was a working development workaround. Timing instrumentation placed much of that delay before the app's own `main` entry, so the launch problem remains open.

Short single-use invitation codes are hashed in the account database and consumed in the registration transaction. Passwords are not intended to be written to the console credential files. Keep all generated account files, session files, databases, and operational logs private.

## Social interface findings

Opening a Friends screen was not sufficient proof that subsequent sessions would work: cached state initially hid a missing piece of the resident setup. Fresh sign-out/sign-in and newly created local users were necessary regression checks.

Friend-list avatars and profile-card avatars used different response paths. A profile image appearing correctly did not prove the list's data shape was correct. Player search also required its own native search handler rather than relying on the companion's exact-ID friend lookup.

The compatibility layer contains incomplete and fallback endpoints. A successful HTTP status is not evidence that the corresponding console feature is implemented. In particular, generic empty objects can pass transport checks while failing the console's JSON parser.

## Party and voice design

The project's current voice direction is Freedom's own authenticated WebSocket relay, with **FV01** audio frames. It does not depend on completing the earlier native Push2/RTC bridge experiments. Those older experiments and the Go media bridge are research material.

The resident discovers the user's current native party, authenticates the native voice socket, and joins that party's relay room. The backend checks both the bound account and current party membership; an invitation alone does not authorize audio. Native parties allow up to sixteen members. The relay rebuilds sender identity from authenticated socket state and sends frames to other room members.

FV01 currently carries signed 16-bit little-endian mono PCM at 16 kHz in 20 ms frames. This is an interim format with substantial bandwidth cost. A production deployment needs codec negotiation, likely a lower-bitrate codec, and measured relay limits.

The native audio worker owns console capture/playback. The resident owns credentials, WebSocket transport, and party lifecycle. Bounded shared memory passes audio between them. The latest integration discovers the Party daemon dynamically and validates identity and mappings again after restarts; an old fixed process ID is not the intended design.

Server cleanup removes the final member's empty party immediately on an explicit leave. Every member also receives a reconnect grace period, including members whose voice socket never opened. This addresses parties remaining open with ghost members after players leave or disappear. Persisted event counters are pruned when their party context is no longer live.

The latest client recovery code distinguishes a transient daemon lookup failure from a confirmed restart, retries safe installations, and avoids reinjecting when cleanup is uncertain. These changes compile and have local test coverage where applicable, but they still need real leave/rejoin and daemon-restart tests. Successful single-console echo is not two-console call validation.

## Native cloud-save findings and stopping point

There are two distinct save paths in this tree: the companion/raw-file API and the built-in Settings cloud-save protocol. A synthetic transfer through the former does not validate the latter.

The native subscription response expects a boolean `authorization`. Returning that field allowed the Settings upload screen to open. It then showed `Can't calculate space` with nothing selected, and `Exceeded` when a local save was selected. No real game-save upload or restore was completed.

The observed native list schema names `maxDataSize`, `totalDataSize`, `lastSyncEndDateTime`, and `titlesList`. The first two are unsigned decimal 64-bit values. The native client has an explicit empty-account HTTP 404 path. A populated 200 response and its required nested fields still need a successful console trace.

Adding capacity fields to the cloud organizer's inventory response was only a hypothesis. The subsequent console visits did not request that inventory endpoint or the native app-list endpoint, so the hypothesis was not validated and should not be treated as the capacity fix.

The last source change before release preparation corrected the migration-eligibility response to include boolean `migrationEligible: false`. Read-only parser analysis showed the field is required; the prior generic `{}` response was invalid for that parser. The focused server tests passed. **This final change was not deployed or tested on the console**, and it has not been shown to resolve capacity calculation.

Native saves use a title transaction and multipart object transfers, not one generic file PUT. The candidate implementation separates a numeric unsigned 64-bit sync revision from a UUID data revision, stages objects until completion, binds declared files and sizes to a title transaction, enforces account ownership and quotas, and verifies stored size and SHA-256 before restore streaming. Expired stages are reclaimed. Large integer revisions are kept as decimal strings where JavaScript number precision would be unsafe.

The new `native-cloud-*` modules have local tests, including multipart and ranged downloads, but are intentionally not mounted as a working Settings backend. Unimplemented native writes return an error rather than reporting a false success. The next developer should capture the missing capacity request and accepted response, finish the transaction/parts response contracts, then verify an upload and restore using a separately backed-up disposable save belonging to the same local account.

## Development and configuration

Start with the [backend setup guide](docs/BACKEND-SETUP.md), then the
[console setup guide](docs/CONSOLE-SETUP.md). The [developer handover](docs/DEVELOPER-HANDOVER.md)
maps the active code, earlier experiments, verification limits and next tasks.

All deployment destinations in this release are placeholders. Values such as `example.invalid` are deliberately nonfunctional. Review configuration across the server, reverse proxy, native title, payload, companion launchers, and deployment scripts before connecting a console. Some native URL substitutions have strict byte-length constraints; replacing a hostname arbitrarily can invalidate a build assertion or a runtime layout assumption.

The backend uses Node.js 24 or newer and SQLite through Node's built-in SQLite API. From the project root:

```sh
npm ci --prefix server
npm test --prefix server
npm start --prefix server
```

The development HTTP listener binds to `127.0.0.1:9443`. The companion is at `/freedom/` and the TV interface at `/freedom/console/`. Use a separately configured HTTPS reverse proxy for a console-accessible deployment. Configure a fresh data directory, log directory, origin, invitation policy, and any internal provisioning key; do not reuse development credentials or expose internal provisioning interfaces publicly.

The unified payload build requires Linux or WSL, Bash, Python 3, Zig, a compatible public PS5 payload SDK, and the binutils-style utilities used by the build scripts. `PS5_PAYLOAD_SDK` selects the SDK location. Public TLS root certificates used by `gen_tls_roots.py` are dependency material, not deployment private keys. Experimental voice presence and party audio are separate build flags, and party audio requires presence to be enabled.

**The unified payload is not turnkey buildable from this sanitized snapshot.** The opaque activation template behind `auth_dat.h` and the original offline-activation template files have been removed. The placeholder header stops compilation deliberately unless a reviewed local `auth_dat.private.h` is supplied; that private filename is ignored by Git. The appropriate locally obtained input and its format must be reviewed before restoring that build dependency; do not fill it with fabricated bytes or assume that another user's template is interchangeable.

The native title uses its own `Makefile`, LLVM/Clang/lld tooling, and dependency bootstrap scripts. Start with `make doctor` in `client-native/` and consult that component's build instructions and notices. Ignored dependency caches, generated runtime modules, packaged titles, compiled ELFs, and development images are not release inputs. Any omitted presentation assets must be supplied or regenerated before building the title.

The native runtime can be regenerated from the included `tooling/native/` sources with the component's `make libc` target. The launcher requires a 512 × 512 PNG icon. The illustrated form reads `assets/login.tiled.deflate` and `assets/register.tiled.deflate`, generated by `tools/make_login_surface.py` from developer-supplied login and registration PNGs. Controller text rendering reads `assets/font.bin`, produced by `tools/make_font_atlas.py`; configure a font whose license permits your intended use. These Python asset tools require Pillow. Optional launcher backgrounds and selection audio are separate assets and are not needed to describe or test the backend. The sanitization deliberately omits unaudited binary artwork and font data.

The optional Go/Pion bridge has its own `go.mod` and tests. Its health endpoint reports that native compatibility is incomplete. Passing its synthetic RTP test does not validate the console voice path.

The release source has not been revalidated as a clean-machine console installation. The sanitized backend passed 83 tests; one integration test is explicitly skipped because its console-derived party configuration fixture is omitted. All three RNPS form tests passed. The optional Go bridge tests were not rerun during release preparation because Go was unavailable in that environment. See [omitted server inputs](server/PRIVATE-INPUTS.md) and the [release audit](docs/RELEASE-AUDIT.md). Build success, host tests, and historical hardware observations are separate forms of evidence.

Use `server/.env.example` as a configuration outline; it contains no usable credentials. Node does not load it automatically: copy it to an ignored local `.env`, configure it, and run `node --env-file=.env server.mjs` from `server/`. Before sharing future changes, run `python tools/check_release_privacy.py` and review the staged diff. The automated check cannot replace review of new configuration or captured data.

## Suggested continuation order

1. Make a reproducible clean-machine build and configuration flow with the native title packaged alongside the unified ELF.
2. Exercise onboarding from a new local user through reboot, resident startup, expiration, logout, and relinking.
3. Run two physical consoles through audible voice, mute, leave/rejoin, network interruption, and daemon restart. Confirm empty parties disappear server-side.
4. Resolve native capacity discovery, finish the save transaction response contracts, and demonstrate a backed-up save upload and restore before enabling automatic sync.
5. Audit remaining fallback routes, reduce audio bandwidth, and measure the complete authenticated HTTPS/WSS deployment under realistic load.

## Licenses and attribution

Preserve existing per-component licenses, SPDX notices, and third-party attribution. The native title foundation includes GPL-3.0-or-later material and its own `LICENSE` and `NOTICE.md`. Dependencies retain their upstream licenses. This README does not assign a new blanket license to all project files; confirm the intended license for project-authored components before describing the entire repository as uniformly licensed.
