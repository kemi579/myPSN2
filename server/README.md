# myPSN2 server (MangoScango edition)

Zero-dependency companion server for the MangoScango fork in the repository
root (`../`). It is built from scratch, little by little, and speaks only to
the fork's "myPSN2 link" web panel (browser-mediated, same LAN, port 9443).

## Run

Needs Node.js >= 22.5 (`node:sqlite`). No `npm install`:

```sh
node server/server.mjs            # or: npm --prefix server start
```

On Windows double-click `start-server.bat` — it prints this PC's LAN URL.
Users persist in `server/data/mypsn2.db` (override with `MYPSN2_DB`), port
with `PORT` (default 9443).

## API

| Endpoint | What |
| --- | --- |
| `GET /` | status page |
| `GET\|POST /mypsn2/discover` | `{ok,service:"mypsn2",v:2}` LAN discovery token |
| `GET /freedom/health` | `{ok,network:"mypsn2",accounts,online,...}` panel health check |
| `POST /mypsn2/register {onlineId}` | issue (201) or return (200) the persistent Account ID |
| `GET /mypsn2/activator/account?onlineId=` | that Account ID for the fork's "Use Freedom ID" |
| `GET /mypsn2/activator/avatar?onlineId=` | 404 until custom avatars land (fork falls back to generator) |
| `POST /mypsn2/presence {onlineId,status}` | online / offline / away / invisible |
| `GET /mypsn2/presence?onlineId=` | read presence back |
| `POST /mypsn2/rooms {onlineId,name}` | create a room; creator joins and goes online |
| `GET /mypsn2/rooms` | list rooms + members |
| `POST /mypsn2/rooms/join\|leave {onlineId,roomId}` | membership |

All responses carry `Access-Control-Allow-Origin: *` because the caller is
the fork's browser UI on `:6770`. Users and rooms persist in SQLite.
`GET /` is the site page: register, create a room, and find/join rooms from
the browser — the same rooms the PS5 panel (`:6770`) lists. Next steps, little by little: persistent rooms, then a voice/star
protocol carried by the ELF in `../src/` — every step proven on hardware via
logs only, no dumps.
