# myPSN2 patches to the upstream Freedom Network snapshot

Upstream: https://github.com/GronedWaffel/freedom-network (imported 2026-12-30).
All other files in this directory are verbatim from the upstream public snapshot and can be
verified against `SOURCE-MANIFEST.sha256` with `python3 scripts/verify-vendor.py`.

Deliberate local modifications:

| File | Change | Reason |
| --- | --- | --- |
| `server/server.mjs` | Added optional `extension` parameter to `createFreedom()` and one hook `if (extension && await extension(req, res, pathname, { db, auth, social, realtime })) return;` at the top of `dispatch()`. | Lets the myPSN2 product layer add its own routes, corporate service registry and health payload with access to live core instances, without forking the account/native compatibility logic. When `extension` is null, behavior is identical to upstream. |
| `server/npshell.mjs` | `const F_HOST = "server.example.invalid"` became `const F_HOST = process.env.FREEDOM_HOST \|\| "server.example.invalid"`. | The console-facing hostname is deployment data, not source. The native title and the resident payload are compiled with the same name (see `tools/console/brand.py`), so the server must be configurable to match. Default and all upstream tests are unchanged. |

No credentials, private activation templates, console dumps or hosted endpoints were added.
