# Inputs intentionally omitted from the source release

The server tests run with synthetic users and temporary data. No live databases,
accounts, session files, private environment files or logs are included.

The native compatibility experiments referenced two console-derived inputs:

- `server/party_config_sony_v1.env`: an opaque party configuration envelope.
  It is omitted. The corresponding fixture integration test is explicitly
  skipped when absent. This is not the server's environment configuration.
- Root `urlconfig_manifest.json`: a captured service URL configuration map.
  It is omitted. The server reports its absence and uses its existing fallback.

Native console parity is not established without reviewing these dependencies.
The release does not include instructions to manufacture or modify signed data.
Keep any independently obtained local inputs outside your public Git history.

Client activation also requires an omitted opaque input behind
`client-elf/auth_dat.h`; the public placeholder deliberately stops that build.
