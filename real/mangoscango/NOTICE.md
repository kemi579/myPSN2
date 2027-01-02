# NOTICE — licensing boundary

This directory (`fork/mangoscango-mypsn2/`) is a fork of
**MangoScango/ps5-account-tools** <https://github.com/MangoScango/ps5-account-tools>,
Copyright (c) MangoScango and contributors, licensed under the
**GNU General Public License v3.0** (full text in `LICENSE`).

Fork base: upstream `main` @ `00c939f` (“add account id recovery”),
plus the upstream v1.4 feature set.

myPSN2 changes in this fork (whole-directory GPL-3.0 applies):

- `assets/index.html`: “myPSN2 link” panel — server URL + online ID fields
  (localStorage), health check, fetch of the server-issued Account ID into
  the existing custom-ID field / ID comparison, avatar fetch from the
  myPSN2 profile through the existing upload/apply endpoints.
- `Makefile`: output binary renamed to `mangoscango-mypsn2.elf`, header note.
- `README.md` (this fork’s) and `UPSTREAM-README.md` (upstream README,
  verbatim).

No C sources under `src/` were modified.

## Boundary with the rest of myPSN2

- This fork is a **separate component**. It is not linked into the Freedom
  resident ELF (`vendor/freedom-network/client-elf/`), shares no code with
  it, and is built by its own CI workflow
  (`.github/workflows/build-mangoscango-fork.yml`).
- It talks to the myPSN2 server only through the documented HTTP endpoints
  (`/freedom/health`, `/mypsn2/activator/account`,
  `/mypsn2/activator/avatar`) implemented in `src/extension.mjs` of the
  myPSN2 repo. The console payload itself makes no server calls; the
  browser UI does.
- Upstream credits (from `UPSTREAM-README.md`): soniciso/elf-arsenal
  foundation payload; ps5-payload-dev/offact original offline activation
  technique; earthonion/np-fake-signin original fake sign-in technique.
