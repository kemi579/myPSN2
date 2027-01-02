# real/ — clean slate

Started from zero (2027-01-02) by operator request: this folder contains
**only** the two pieces of the current stack, with nothing else carried over.

```
real/
  mangoscango/   MangoScango PS5 Account Tools fork (GPL-3.0, separate
                 component — see mangoscango/NOTICE.md) with the myPSN2
                 panel: fetch the server-issued Account ID, compare IDs,
                 avatar from the myPSN2 profile.
  server/        Our server for the home PC (Node >= 22.5): the myPSN2
                 product layer (src/), the Freedom core it runs on
                 (vendor/freedom-network/server/) and the web UI (web/).
                 Includes /mypsn2/discover LAN discovery, the activator
                 hint (activatorUrl in /freedom/health) and the
                 /mypsn2/activator/* endpoints the fork panel uses.
```

## Run the server (PC)

Windows: double-click `server/start-server.bat` (installs deps on first run,
prints the LAN addresses). Or manually:

```sh
cd real/server
npm ci
npm start          # http://<PC-IP>:9443/mypsn/
```

The PS5 finds this server by itself on the LAN (title auto-discovery) — no
IP is typed on the console.

## Console side

Inject the fork ELF (`mangoscango-mypsn2.elf`, built by the
`Build MangoScango myPSN2 fork` workflow), open `http://<PS5-IP>:6769/` in a
PC/phone browser, set this server’s URL + your online ID in the myPSN2
panel, then “Use Freedom ID” → Activate → Sign in. Details, caveats and the
rest of the chain (Sign In title, preactivation Freedom ELF, resident) are
documented in the repository-wide `docs/PORT-14.40.md`.

## What is intentionally not here

The Freedom resident ELF, the Sign In title sources and the historical
vendor tree stay in the repository root for now (the server’s Freedom core
under `server/vendor/` is a copy; the root tree is the legacy original).
`real/` is the going-forward home: new work lands here first. Nothing in
`real/mangoscango/` is linked into the server or the resident; the fork is
a standalone GPL-3.0 component that talks to this server only through the
browser-mediated panel endpoints.
