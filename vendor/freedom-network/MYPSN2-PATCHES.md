# myPSN2 patches to the upstream Freedom Network snapshot

Upstream: https://github.com/GronedWaffel/freedom-network (imported 2026-12-30).
All other files in this directory are verbatim from the upstream public snapshot and can be
verified against `SOURCE-MANIFEST.sha256` with `python3 scripts/verify-vendor.py`.

Deliberate local modifications:

| File | Change | Reason |
| --- | --- | --- |
| `server/server.mjs` | Added optional `extension` parameter to `createFreedom()` and one hook `if (extension && await extension(req, res, pathname, { db, auth, social, realtime })) return;` at the top of `dispatch()`. | Lets the myPSN2 product layer add its own routes, corporate service registry and health payload with access to live core instances, without forking the account/native compatibility logic. When `extension` is null, behavior is identical to upstream. |
| `server/npshell.mjs` | `const F_HOST = "server.example.invalid"` became `const F_HOST = process.env.FREEDOM_HOST \|\| "server.example.invalid"`. | The console-facing hostname is deployment data, not source. The native title and the resident payload are compiled with the same name (see `tools/console/brand.py`), so the server must be configurable to match. Default and all upstream tests are unchanged. |
| `client-elf/freedom_fw.h` | New local header (not in the upstream manifest): shared firmware gate `freedom_fw_supported()` / `freedom_fw_patch_classes_verified()`. Default (`FREEDOM_ALLOW_FW_1440=0`) accepts only 13.60 (`0x1360`), exactly like upstream. With `FREEDOM_ALLOW_FW_1440=1` it also accepts 14.40 (`0x1440`). | The four entry points of the community build each had a private hardcoded `!= 0x1360` check; a 14.40 port must parameterize them in one place instead of deleting checks file by file. See `docs/PORT-14.40.md` in the myPSN2 repository. |
| `client-elf/freedom.c` | Resident `main()` uses the shared gate, captures the firmware word, and — only when the firmware's patch classes are not re-verified (14.40 candidate) — skips the Hermes profile-host patch and the party error-return workaround, logging the skip. All other classes (hostname sweep, exact-string patches, symbolic `libSceNpManager` signed-in patches, TLS bypass with expected-byte checks) are unchanged and fail closed when they do not match. | The Hermes patch depends on a hardcoded heap VMA offset (`0x1018000`) and the party workaround on instruction patterns; neither has been re-measured on 14.40. Everything else verifies itself at runtime (symbol/string/expected-bytes) and patches nothing on mismatch. |
| `client-elf/freedom_community.c` | Entry `main()` firmware check replaced by the shared gate (`freedom_fw_supported` + `FREEDOM_FW_REQUIRED_TEXT`). | Same gate as above; this file is the actual build entry point (`build_community.sh`), so its private copy of the check also had to go through the shared header. |
| `client-elf/freedom-signin.c` | Offline-activation entry uses the shared gate. | The activation step is linked into the same unified ELF; leaving its private `0x1360` check would abort a 14.40 candidate even with the other three checks parameterized. |
| `client-elf/freedom_setup.c` | Phone-link setup entry uses the shared gate. | Same unified-ELF linkage as `freedom-signin.c`. |
| `client-elf/build_community.sh` | New optional env `FREEDOM_ALLOW_FW_1440` (0/1, default 0) forwarded as `-DFREEDOM_ALLOW_FW_1440`; a 1-build's output name gains a `_fw1440` suffix. | The flag must be a build choice, never a runtime one, and the experimental artifact must not be confused with the verified 13.60 candidate. Default build output and flags are unchanged. |

No credentials, private activation templates, console dumps or hosted endpoints were added.
