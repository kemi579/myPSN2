# Freedom Sign In and console client setup

This guide describes the native sign-in title and unified client source included
in this release. The development flow was exercised on firmware **13.60**. The
sanitized public tree has not been rebuilt and installed on a clean console.
There is no preconfigured title package or ELF in this source archive.

The native title is a separate home-screen app. It does not replace the built-in
Add User/Get Started screen. Create a local console user first. The historical
route experiments in `client-rnps/` are not the active onboarding procedure.

## Components and prerequisites

| Component | Source | Purpose |
| --- | --- | --- |
| Freedom Sign In title | `client-native/` | Controller-based account registration and login, local credential storage. |
| Unified client | `client-elf/freedom_community.c` | Imports the current user's account, performs local setup, then starts the resident client after reboot. |
| Backend | `server/` | Account API, invitations, bound console credentials, social services and experimental party/save services. |

Set up your own backend using [BACKEND-SETUP.md](BACKEND-SETUP.md) first. Confirm
its HTTPS health endpoint and account service work before testing the title.
Use a console already prepared for its supported homebrew development workflow,
a compatible title loader, and your own local payload-loading tool. This guide
does not supply a jailbreak or instructions to defeat platform signatures.

For the title build, use Linux or WSL with Bash, Make, Python 3, LLVM/Clang,
Clang++, lld-compatible tooling, archive utilities, Git and the download utilities
listed by `make doctor`. The scripts fetch their declared public dependencies
into an ignored cache. Python artwork tools require Pillow. See the component's
[getting-started guide](../client-native/docs/GETTING_STARTED.md) for details.
The separate unified ELF build uses Zig and a compatible public PS5 payload SDK.

## Configure your own HTTPS service

The example host is deliberately nonfunctional. Configure the account origin
in `client-native/src/push_relay_http.h` (`FREEDOM_PUSH_HTTP_ORIGIN`). The title
posts to `/freedom/api/console/login` or `/freedom/api/console/register` beneath
that origin. It expects the backend's web session, bound console credential,
account identifier and online ID response fields.

The backend and resident client have separate endpoint constants; setting
`FREEDOM_ORIGIN` on the server does not rewrite client binaries. Review the
endpoint configuration locations described in the backend guide. In particular,
native voice has both a hostname and a connection-address placeholder. Some
resident URL layouts impose fixed string lengths. They need a developer's
review when choosing a host; do not remove their assertions just to build.

Use valid HTTPS for account credentials. Historical resident experiments include
changes that weaken certificate validation; this remains a security limitation
of the research snapshot, not a completed secure deployment design. This guide
does not describe applying or extending those changes.

## Regenerate the omitted presentation assets

The source release excludes artwork binaries, the font atlas and built title
packages. Use artwork and fonts you are permitted to use and redistribute.

1. Supply `client-native/sce_sys/icon0.png` as a 512 × 512 PNG. The optional
   `tools/make_freedom_icon.py` generator creates Freedom artwork from shapes,
   but currently assumes the Windows Segoe UI font path. On Linux/WSL, supply
   your own icon or configure its local font path before running it.
2. Supply login and registration source PNGs at root `build/console-login.png`
   and `build/console-register.png`. The existing form overlay uses fixed field
   positions in `client-native/src/main.cpp`; design matching artwork or update
   the layout and artwork together.
3. From the repository root, generate the surfaces and a text atlas:

   ```sh
   python3 client-native/tools/make_login_surface.py
   python3 client-native/tools/make_font_atlas.py /path/to/licensed-font.ttf
   ```

These write `client-native/assets/login.tiled.deflate`,
`register.tiled.deflate` and `font.bin`. The first two are tiled frame surfaces;
renaming ordinary PNG files to these filenames will not work. Optional launcher
backgrounds and audio are not required. No music or audio assets are supplied.

## Build the native title

Keep the sample Freedom application identity while first reproducing this
snapshot. Its `PPSA93939` title ID is also used by the staging helper and the
unified ELF's sandbox handoff path. Changing only `sce_sys/param.json` breaks
that relationship. Treat an identity change as a coordinated source change.
The metadata includes persistent download storage used by account handoff.

From `client-native/`:

```sh
make doctor
make libc
make assets-check
make app
```

`make libc` rebuilds the included independently authored runtime source; the
excluded `runtime/libc.prx` is a generated output. The application output is
assembled under `client-native/dist/PPSA93939/`, including `eboot.bin`, metadata,
runtime module and supplied assets. Preserve the component's license notices.
Build and validation failures need to be resolved before console installation.

## Unified ELF: an intentionally missing build input

The public `client-elf/auth_dat.h` stops compilation unless a reviewed local
`auth_dat.private.h` is supplied. Opaque activation-template bytes were excluded
from the release. The source interface expects a complete byte array named
`auth_dat`, since it uses `sizeof(auth_dat)`; no template contents are provided.
Do not invent bytes, copy another user's account material, or commit a local
template. The private header filename is ignored by Git.

The intended entry and build script are `freedom_community.c` and
`build_community.sh`. `PS5_PAYLOAD_SDK` selects the payload SDK. The script's
default output is `build/freedom_community_candidate.elf`; optional voice
presence and party audio candidates have separate names and flags. Party audio
requires presence. They remain experimental and do not establish two-console
voice readiness. A standalone probe is not the unified setup client.

## Install and launch the title

Close a previously running copy before replacing its files. Use your compatible
local homebrew title loader's supported import, registration and mount flow for
the assembled title folder. During development, direct title registration alone
produced a launch error; a compatible ShadowMount-managed mount allowed launch.
No universal installer or verified clean-console packaging flow is included.

`client-native/tools/stage_console.py` can transfer an owned development title
folder over the configured console FTP service, but **transfer is not title
registration or mounting**. With `PS5_HOST` and `FTP_PORT` set locally to your
console and currently loaded FTP service, its source-root command is:

```sh
python3 client-native/tools/stage_console.py "$PS5_HOST" --port "$FTP_PORT" --base /data/homebrew
```

Read its ownership checks first. Do not overwrite an unrelated installed title.

Open the Freedom Sign In tile on the same local user you intend to link. Use
the directional pad to select a field and Cross to open the controller keyboard.
Cross adds a character, Square deletes, R1 changes the key page, and Triangle
or Circle returns to the form. Select the form's Sign In or Create Account
action after completing the fields. The phone-link menu action is unfinished.

New IDs use 3–16 letters, numbers, underscores or hyphens; passwords use 10–128
characters. Create Account requires an operator-issued invitation when the
backend requires invitations. Existing accounts use Sign In, with no new invite.
The successful app message is `LINKED - RUN FREEDOM TO ACTIVATE`.

## Import, reboot and reuse the same ELF

1. Leave the successfully linked Sign In title running for the first import.
2. Load your reviewed unified ELF while that same local user remains active.
3. If it reports that the user was activated and requests a reboot, reboot.
4. Restore your normal homebrew environment, select the same local user, and
   load the same unified ELF again to start the resident client.
5. For another local user, repeat that user's own sign-in and import. Do not
   copy the previous user's credential files into the new user's directory.

The title stores its private handoff under `/download0/freedom/users/<local-user>/`.
While the app runs, the payload can access that title's mounted download storage
and copy validated records into `/data/freedom/users/<local-user>/`. The stored
files are credentials, not passwords; treat them as secrets. Closing the title
before the first import can remove the required mount. After a successful import,
resident startup uses its own private copy. A changed foreground user stops the
current resident, so start the client for the user now selected.

## Troubleshooting and remaining limitations

| Symptom | Check |
| --- | --- |
| Tile exists but cannot launch | Verify the compatible loader registered and mounted the complete current title folder; FTP transfer alone is insufficient. |
| Slow or initially black launch | The old development build could take minutes before its page appeared. Returning to the home screen and back was a workaround; the delay is unresolved. |
| Old artwork or old behavior | Close the running app before replacing files, and verify the loader's mounted source is the new build. |
| `STORAGE ERROR` or `SAVE ... ERROR` | Check the title's persistent download storage and metadata. Normal title launches cannot assume `/data` is visible inside their sandbox. |
| `INVALID SERVER RESPONSE` | Check endpoint/version compatibility and the account's exact ID capitalization; this native client compares the returned ID exactly. |
| Link-user notification from the ELF | Confirm the foreground user signed in, leave the title running, and check that the title ID and handoff path agree. |
| Reboot still requested | Follow the actual reboot step; relaunching the app does not change the recorded boot identity. Do not fabricate the activation marker. |
| Friends work but voice or saves fail | Those features have independent unfinished paths. Two-console voice and native Settings upload/restore have not been verified. |

Keep session files, local activation inputs, logs and console captures out of
public bug reports. Report only redacted status messages. The sanitized source
needs a new complete build/install test before it can be called a console release.
