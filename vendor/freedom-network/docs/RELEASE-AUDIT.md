# Public source preparation

This folder is a fresh, sanitized source snapshot with no inherited Git history.
It is intended for review and publication as research in progress. It is not a
preconfigured binary release or a copy of the development machine.

## Excluded material

- Private handoff and original investigation documents.
- Real environment files, deployment credentials, account/session files,
  databases, logs, packet captures and save data.
- Console memory exports, firmware/app bundles, opaque activation templates,
  and the console-derived party configuration envelope and URL manifest.
- Compiled payloads, packages, native runtime binaries, dependency caches,
  build outputs, artwork/font binaries, archives and nested Git history.

## Sanitized material

- Deployment destinations use reserved example domains and IPv4 addresses.
- Developer workstation paths and owner handles were removed or replaced.
- Personal account, local-user, session and capture identifiers were replaced
  with synthetic values. Protocol constants such as the WebSocket GUID and
  integer boundary values retain their functional meanings.
- Opaque activation bytes were replaced by an explicit build dependency on a
  locally supplied, ignored private header.
- The font generator accepts a caller-supplied font instead of assuming a
  developer's workstation font.

Public CA certificates and third-party copyright/license attribution remain.
Tests contain synthetic passwords and tokens that are fixtures, not deployment
credentials. The project does not assign a new blanket license in this snapshot.

## Verification

An independent source review, scans for identifiers and credential patterns,
comparison against selected excluded capture values, and artifact/filename
checks found no remaining known private project data in the release.

The sanitized backend passed 83 tests with zero failures. One optional fixture
integration test is skipped because the fixture is not distributed. Three RNPS
form tests passed. The Go bridge tests were not rerun because the Go executable
was unavailable. Console binaries were not built or loaded from this snapshot;
the omitted activation input deliberately prevents an accidental payload build.

The expanded backend guide was also checked with a new temporary database:
environment-file startup, production health, companion page delivery, invitation
CLI, registration and disabled internal bridge all passed using synthetic data.
The Nginx/systemd examples and console build guide still require validation on
the new operator's host and hardware.

Run `python tools/check_release_privacy.py` before sharing future changes.
Its output reports file locations without printing potentially sensitive values.
It catches common artifacts and patterns, but cannot prove arbitrary new source
contains no secrets. Review new captures, configuration and binary inputs manually.

This snapshot was prepared independently of any private Git history. Publication
uses a fresh initial commit with a neutral author name and a GitHub no-reply
email address rather than the workstation's personal Git identity.
