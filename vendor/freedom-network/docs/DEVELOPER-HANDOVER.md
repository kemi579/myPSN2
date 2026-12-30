# Developer handover

Start with the [README](../README.md), then [backend setup](BACKEND-SETUP.md)
and [protocol notes](PROTOCOL-NOTES.md). This document explains how the work
fits together and where another developer can continue. It is newly written
from source and recorded outcomes; private investigation history is excluded.

## Evidence and release boundary

Hardware work targeted firmware 13.60. The project has useful working pieces,
but the complete product has not passed a clean-machine installation test.
Treat the following as distinct evidence levels:

- **Observed on a console:** a person saw the feature or heard the audio.
- **Local integration test:** synthetic clients exercised the implementation.
- **Static observation:** a parser, serializer, or call shape was identified.
- **Candidate:** code exists, but the intended console path has not accepted it.

Historical successful behavior is not automatically proof for the latest
candidate. The last voice recovery changes, for example, compiled and started
their discovery worker, but had not completed their party lifecycle tests.

The sanitized backend passed 83 tests with one optional fixture test skipped;
three RNPS form tests passed. The omitted fixture, activation input, artwork,
and runtime build requirements are described in [private inputs](../server/PRIVATE-INPUTS.md)
and the README. No compiled console payload is distributed here.

## Which code is active?

| Area | Entry points and supporting files | Role |
| --- | --- | --- |
| Backend | `server/server.mjs`, `database.mjs`, `http.mjs` | HTTP service, SQLite schema, request limits/errors, lifecycle. |
| Accounts | `auth.mjs`, `invite-codes.mjs`, `device.mjs` | Password authentication, sessions, invitations, companion/device linking. |
| Console identity | `console-provision.mjs`, `provision-np-token.mjs` | Bind a console credential to an authenticated Freedom account. |
| Native social compatibility | `npshell.mjs`, `party-push2.mjs`, `avatar.mjs` | Native route shapes, parties, profile images, event payloads. |
| Companion events | `realtime.mjs`, `pc-companion/` | Browser social updates and WebRTC signaling. |
| Native media relay | `voice-relay.mjs` | Authenticated FV01 party rooms and separate diagnostic rooms. |
| Unified console entry | `client-elf/freedom_community.c`, `build_community.sh` | Import the foreground user's account, activate when required, then start the resident after reboot. |
| Resident social client | `client-elf/freedom.c` | Existing firmware-specific social integration, singleton ownership, foreground-user lifecycle. |
| Native account title | `client-native/src/` | Home-screen sign-in/register title, custom keyboard, account HTTP client, rendering. |
| Native voice client | `freedom_voice_presence.c`, `freedom_voice_wss.c`, `freedom_voice_packet.c`, `freedom_voice_pcm.c` | Party discovery, authenticated media connection, framing, audio conversion. |
| Native audio worker | `freedom_voice_party_audio.c`, `party_voice_full_duplex_worker.S` | Console capture/playback and bounded communication with the resident. |
| Raw-file saves | `server/saves.mjs`, `client-elf/freedom_save_native.c` | Authenticated storage and a standalone native transfer experiment. |
| Settings save candidates | `native-cloud-store.mjs`, `native-cloud-api.mjs`, `native-cloud-title.mjs`, `native-cloud-title-api.mjs` | Unmounted title transaction and multipart adapters. |

The `client-rnps/` Add User experiments, many `probe_*` files, old party relay
installers, Push2 diagnostics, and `media-bridge/` are research branches of the
work. Preserve their warnings. Running a standalone probe is not equivalent
to exercising the unified client. The Go/Pion bridge is separate from FV01.

The old deployment scripts reflect a split service layout. A new installation
should follow the setup guide and deliberately choose its data/state layout.
Native party routes and native voice must reach the same live Node process.

An incompatibility between the development DNS setup and a locally hosted
WebKit autoloader was reported separately. The investigation was paused and no
fix was validated. Do not infer that a working post-jailbreak social connection
proves the pre-jailbreak launcher or DNS workflow is compatible.

## Onboarding: what was learned

The original goal was to show Freedom account entry through the built-in Add
User/Get Started route. Read-only investigation, label tests, and temporary
route experiments did not yield a reliable account flow. The route could
remain loading or fall back to local-user creation. That approach was set aside.

The accepted direction became a separate native home-screen title after a
normal local console user exists. A tile appearing in the home screen did
not prove its executable was correctly staged or mounted. Title launch,
startup presentation, input, authentication, and persistent storage were
separate problems and were tested separately.

The title's custom controller keyboard worked. The attempted platform keyboard
dialog did not reliably appear in the tested context, so it is not the working
input path. UserService initialization was necessary for controller handling.
Artwork allocation and executable layout also affected early launch attempts.

The remaining slow first presentation can take a long time. Returning to the
home screen and then the title was a development workaround. Timing markers
placed much of the delay before the application's own `main`, so replacing
the renderer alone is not an established solution.

The most important storage finding is the sandbox boundary. The title writes
its persistent account files under `/download0/freedom/users/<local-user-id>/`.
A normal title cannot assume the payload's `/data` directory is visible.
The unified ELF imports the foreground user's account while the title's
download mount exists, validates it, and stores its own private per-user copy.

The initial import therefore still requires leaving the title running.
After import, reboot and resident startup use the payload-owned copy. A new
local user must never inherit credentials from another user's directory.
The same ELF performs activation, records that a reboot is required, and
starts the resident only after that reboot. Multiple local-user setups were
observed working. Removing the first-import timing dependency remains work.

The title is still a separately staged component. Packaging its installation,
updates, and the unified ELF into an understandable community workflow is
unfinished. The opaque activation template is deliberately absent from this
public copy; do not treat the placeholder header as an activation implementation.

## Friends, profile, and search

The built-in Friends list, names, avatars, profile cards, online status, and
player search were observed working against Freedom. Native list/profile/
presence APIs use different wrappers, even when endpoint names look similar.
The exact distinctions are collected in the protocol notes and `npshell.mjs`.

An image appearing in a profile card did not prove list avatars were correct.
Likewise, returning friend IDs did not populate the detail and presence calls.
Universal player search needed its own handler; companion friend lookup was
not a substitute for the built-in search protocol.

Caches concealed regressions during development. Closing/reopening a screen
was sometimes insufficient. Fresh local users, sign-out/sign-in, and reboot
tests were necessary to distinguish a working setup from cached success.

Transport trust remains security debt in the firmware-specific resident.
Some historical experiments weakened platform certificate checks. A working
screen does not establish a sound trust model; this requires independent
security review before treating the client as suitable for broad deployment.

## Parties: state and cleanup

The native party API implements creation, invitations, discovery, membership,
access checks, and persistence. The console accepted creation/invitation
responses during development. A party card alone did not prove working media
or delivery of later membership events.

The important cleanup bug was server-side ghost membership. Earlier cleanup
only began after a member had opened a voice socket. A party whose owner never
connected to voice could therefore remain present after the real player left.

Current code starts a 90-second presence grace for every new/restored member.
A connected voice socket cancels that member's timer; disconnection restarts
it. Expiry removes membership and deletes the empty session. Explicit final-
member leave deletes the party immediately and closes the member's media
connection. Event sequence state is pruned when its member context disappears.

The corresponding server tests cover never-connected parties, restart recovery,
explicit leave, socket closure, and snapshot cleanup. The current console
candidate still needs leave, rejoin, disconnect, and daemon-restart coverage.
Browser/native UI caches must be checked separately from the persisted server state.

## Voice: current integration and remaining proof

Early native Push2/RTC bridge work did not reach a dependable complete voice
call. Freedom's own authenticated WSS relay became the active direction.
The resident discovers the user's party, authenticates, joins its relay room,
and exchanges FV01 audio. Invitations alone do not authorize a media join.

Single-console experiments demonstrated microphone capture, playback, and
audible server echo. Local relay tests exercise delivery between authenticated
synthetic peers. **Two physical consoles have not completed an audible
full-duplex call with this integrated candidate.**

The audio format is currently mono PCM at 16 kHz, with a 20 ms frame. The
protocol notes give framing and reconnect behavior. A lower-bitrate codec,
negotiation, quality/jitter measurements, and realistic bandwidth/load limits
remain necessary. Synthetic loopback load does not establish public-service capacity.

The resident must discover `ScePartyDaemon` dynamically. A new party or daemon
restart must not require a developer to enter another process ID. The audio
driver validates daemon identity and mapped shared state before reuse/cleanup.
Failure to list processes is treated as unknown, not proof that the daemon died.

Recent recovery work retries an audio install after a short delay when cleanup
was confirmed or the daemon changed. Ambiguous cleanup blocks another install
into that same daemon. A socket write failure drives connection recovery;
capture is stopped after a prolonged disconnect. Discovery changes also stop
an old session's worker even when the media socket is already disconnected.

A transient foreground-user lookup previously ended voice discovery while
the outer resident remained alive. The worker now tolerates an unknown lookup,
and the resident monitors worker health. A confirmed user switch stops the
old user's client. These fixes are present, but hardware regression coverage
on the newest candidate is incomplete.

## Cloud saves: exact stopping point

The raw-file API already has authenticated storage, quotas, isolation, and
synthetic transfer tests. A native generated-file round trip also demonstrated
large-file transport and verified bytes. No real game-save restore was proven.
`freedom_save_native.c` remains a separate experiment rather than a Settings hook.

The built-in Settings path requires a different title transaction protocol.
The subscription response now supplies the required boolean `authorization`,
which allowed Settings to reach the upload screen. The next blocker is capacity:
no selection showed `Can't calculate space`, and selecting a save showed
`Exceeded`. Upload stayed disabled.

The investigated root list fields are `maxDataSize`, `totalDataSize`,
`lastSyncEndDateTime`, and `titlesList`. The first two are unsigned 64-bit
decimal values; the native parser also has an empty-account HTTP 404 path.
A successful populated response and its nested model remain unverified.
Adding size fields to the organizer inventory was an unvalidated hypothesis.
Subsequent attempts did not call that endpoint or the native list endpoint.

The final local source change adds required boolean `migrationEligible: false`
to the migration-eligibility response. Static parser analysis identified the
field, and focused tests passed. **It was not deployed or console-tested before
release preparation.** It is not an established fix for capacity discovery.

The candidate `native-cloud-*` modules distinguish numeric sync revisions from
UUID data revisions, stage multipart data, enforce declared title/file sizes,
reject stale or conflicting transactions, and publish only complete titles.
Reads verify stored size and hash before streaming. Abandoned transactions
reclaim staged data. Tests exercise isolation, multipart/range reads, corrupt
data, quota failure, and expiration. These adapters are still unmounted.

Successful begin/parts response contracts still require native wire evidence.
The active compatibility layer rejects unimplemented native writes with 501;
it must not claim successful upload after discarding a request. Before any
real-save test, use a separate backup and preserve the save's local-account ownership.

## Authentication, operations, and tests to continue

The account backend hashes passwords and stores token digests. Native bound
credentials are distinct from browser sessions. Invitation codes are consumed
transactionally; short codes and ID collisions have tests. Email verification
and email password recovery were intentionally left unimplemented.

Legacy/fallback identity paths still exist in the native compatibility layer.
Sensitive implemented routes require a bound account, but that is not a full
authorization audit of every fallback endpoint. Generic success objects,
diagnostics, rate limits, revocation behavior, log content, and filesystem
permissions all need review before wider exposure. Keep diagnostic transports
disabled except during a deliberate local test.

| Next gate | Useful starting tests/files | Required evidence |
| --- | --- | --- |
| Reproducible setup | README, native build tooling, unified entry | A new machine can build/configure the required components with reviewed local inputs. |
| Onboarding lifecycle | `console-provision.test.mjs`, `accounts.test.mjs`, `short-invites.test.mjs` | New local user, first import, reboot, relink, expiry, logout, and wrong-user isolation. |
| Party lifecycle | `party-recovery.test.mjs`, `native-voice-state.test.mjs`, `npshell.test.mjs` | Console leave/rejoin and disconnect remove server membership without manual repair. |
| Real media | `voice-relay.test.mjs`, presence/audio client modules | Two consoles hear one another, mute works, recovery works, and stale workers are reclaimed. |
| Settings saves | `native-cloud-*.test.mjs`, `saves.test.mjs` | Accepted capacity/transaction responses, backed-up disposable save upload and restore, interruption recovery. |
| Public operations | Backend setup guide, auth and diagnostic tests | Consistent state ownership, secret rotation, backups, load measurements, and actionable monitoring. |

Keep new findings in terms of request shapes, state transitions, and reproducible
test results. Do not add production credentials, account exports, screenshots,
console captures, or personal deployment information to this public tree.
