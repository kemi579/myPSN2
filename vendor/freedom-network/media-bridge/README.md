# Experimental Freedom media bridge

This is a loopback-only, two-peer WebRTC RTP relay prototype. It produces a real SDP offer and accepts a matching answer through an internal REST API. It does **not** yet implement the native PS5 bridge's first `recvonly` offer and later receive subscription; `/health` reports `nativeCompatible: false`.

## Build and local test

Go 1.27.5 is the tested toolchain. From this directory:

```sh
go test -race -v ./...
go run .
```

The test establishes two Pion peer connections and verifies bidirectional RTP packet relay. The payload is synthetic, so the test establishes transport and forwarding only.

## Internal API

The server listens on `127.0.0.1:9555` by default and refuses a non-loopback bind. `FREEDOM_MEDIA_INTERNAL_KEY` optionally requires `X-Freedom-Media-Key` on every request. Bridge operations require `X-PSN-BRIDGE-TOKEN` after creation.

| Method | Path | Behavior |
| --- | --- | --- |
| GET | `/health` | Reports prototype mode and native compatibility. |
| POST | `/bridges` | Accepts `{}`; returns `bridgeId`, random `bridgeToken`, and an opaque hosting label. |
| GET, DELETE | `/bridges/{id}` | Lists peer IDs or closes the bridge. |
| POST, GET | `/bridges/{id}/peers` | Creates a peer with captured `mediaTypes` and an immediate offer, or accepts the daemon's literal `{}` for a pending peer. GET lists peer IDs. |
| POST | `/bridges/{id}/peers/{peerId}/answer` | Validates Opus/16000/2 and duplex SDP, sets the answer, returns 204. Sony-style `sendonly` is explicitly unsupported. |
| GET | `/bridges/{id}/peers/{peerId}/stats` | Returns ICE and connection state and RTP counters. |
| DELETE | `/bridges/{id}/peers/{peerId}` | Closes the peer. |
| POST | `/bridges/{id}/peers/{peerId}/offer` | For a pending peer, accepts captured `mediaTypes` and returns its first offer. A later renegotiation returns 501. |

`FREEDOM_MEDIA_PUBLIC_IP` can advertise a public ICE host candidate for a later VPS test. `FREEDOM_MEDIA_HOSTING_TYPE` sets the opaque response label; its default `freedom-experimental` is deliberately not a copied Sony region value. The service does not open a public REST listener or change the existing Node server.

Node should authenticate the account and party membership, then call this service over loopback. The SDP and MID mapping must be validated against live PS5 traffic before Node exposes these responses as native voice.
