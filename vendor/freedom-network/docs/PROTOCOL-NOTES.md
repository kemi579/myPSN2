# Freedom protocol and implementation notes

These notes preserve useful API and interoperability findings from development without private captures or operational history. They describe the source snapshot, not a complete implementation of every console service. Firmware observations refer to the tested 13.60 client. Values in angle brackets are explanatory placeholders, not usable credentials or identifiers.

Evidence has three levels here: **observed** means a console behavior was exercised; **implemented** means the Freedom source and local tests define the behavior; **inferred** means static parser/serializer analysis identified fields whose full native exchange is still unverified. A 200 response alone does not establish compatibility.

## Routing and identities

The compatibility server accepts console routes under `/np/<service>/...` and normalizes them to the corresponding `/api/<service>/...` form. The web/companion API lives under `/freedom/api/`. Inspect `server/server.mjs` and `server/npshell.mjs` for the actual mounted routes; the candidate native-cloud adapters are separate modules and are not mounted by default.

Keep three identities distinct: the local console user, the Freedom account ID, and the session/console credential. Account IDs are decimal strings, not JavaScript numbers. Credential bindings identify the Freedom account; client-supplied account IDs must not select another account's data. Keep credentials in authorization fields or the authenticated WebSocket handshake, never in query strings or published logs.

`POST /freedom/api/console/login` and `/console/register` issue a web session plus a separate console credential after account verification. The latter path is relative to the same `/freedom/api` prefix. Successful responses have this shape:

```json
{
  "token": "<SESSION_TOKEN>",
  "expiresAt": "<EXPIRY_VALUE>",
  "npToken": "<CONSOLE_CREDENTIAL>",
  "user": { "accountId": "<DECIMAL_ACCOUNT_ID>", "onlineId": "<FREEDOM_ID>" }
}
```

The native ID constraint is 3–16 ASCII letters, digits, underscores, or hyphens. Short invitations are eight characters, generated from an alphabet that omits confusing characters, stored by digest, and consumed atomically during registration. Email verification and email password recovery are absent.

The native app's persistent writable mount is `/download0`; payload-owned storage is `/data/freedom/users/<local-user-id>/`. The first credential import depends on the native title still running so its download mount remains visible. An account file in another local user's directory must not activate or authenticate the foreground user.

## Friends, profiles, presence, and search

**Observed:** the built-in Friends list, profile cards, avatars, online status, and player search have worked against Freedom on one console. The console asks for several distinct objects; implementing only a list of full user objects is insufficient.

| Route family | Implemented response distinction |
| --- | --- |
| `GET /api/userProfile/v{1,2}/.../users/{user}/friends` | `{ "friends": ["<ACCOUNT_ID>"], "totalItemCount": 1 }`; the array contains ID strings. |
| `GET /api/userProfile/v1/internal/users/{user}/profiles` | One profile object, despite the plural endpoint name. |
| `GET /api/userProfile/v1/internal/users/profiles?accountIds=...` | A map keyed by account ID; unknown IDs are omitted. |
| `GET /api/userProfile/v1/internal/users/basicPresences?accountIds=...` | A map keyed by account ID, each value containing `basicPresence`. |
| `GET /api/userProfile/v2/internal/users/{user}/basicPresences` | One `{ "basicPresence": { ... } }` wrapper, not an ID map. |
| `GET /api/userProfile/v1/internal/users/me/friends/{id}/summary` | Relation and count fields, including `friendRelation`, `friendsCount`, and `mutualFriendsCount`. |

The profile formatter includes `onlineId`, `accountId`, `aboutMe`, `languages`, `isMe`, and `avatars`. Each avatar entry contains a size label and URL; the formatter emits `s`, `m`, `l`, and `xl`. The avatar endpoint returns PNG bytes. List avatars and profile-card avatars required separate response handling during development.

Presence includes `accountId`, `availability`, `primaryPlatformInfo`, and `gameTitleInfoList`. `primaryPlatformInfo` contains the online status, platform, and last-online timestamp. Game entries contain `npTitleId`, `titleName`, `format`, and `launchPlatform` when a current title exists.

Player search uses `POST /api/search/v1/universalSearch`, independently of the companion friend-add API:

```json
{
  "searchTerm": "<SEARCH_TEXT>",
  "domainRequests": [
    { "domain": "SocialAllAccounts", "pagination": { "pageSize": 20, "cursor": "0" } }
  ]
}
```

The implemented response contains `prefix`, `suggestions`, `fallbackQueried`, and `domainResponses`. Each supported domain response has `domain`, `results`, `totalResultCount`, and `next`. Each result has `id` and `socialMetadata` containing `accountId`, `onlineId`, and `avatarUrl`. Search escapes SQL wildcard characters, excludes the caller, and prioritizes exact and prefix matches. Unsupported domains produce empty domain results.

## Native party state

`/api/sessionManager/v2/partySessions` is the main party resource. Create and join responses use **arrays** under `v2PartySessions`. Sending a bare session where the native parser expects the array wrapper can fail even when the properties inside the session are correct.

The create body has one entry under `v2PartySessions` and exactly one initial member belonging to the authenticated account. `accountId: "me"` is resolved by the backend. The maximum supported native party size is sixteen. The session includes `sessionId`, `sessionType`, `maxMembers`, `joinableUserType`, `visibilityType`, `sessionName`, creation/update timestamps, `members`, `bridges`, and `voiceChatChannels`.

Empty `bridges` and `voiceChatChannels` arrays are deliberate. Missing arrays and incorrectly typed optional properties caused native parsing problems. Preserve the accepted member shape instead of inserting arbitrary null properties.

| Operation | Route/behavior |
| --- | --- |
| Create | `POST /api/sessionManager/v2/partySessions` returns a wrapped session. |
| Join | `POST .../{sessionId}/members` or `.../members/me`; verifies access and capacity, then returns the wrapped session. |
| Leave | `DELETE .../{sessionId}/members/me`; removes the current member and deletes the party if empty. |
| List members | `GET .../{sessionId}/members` returns `{ "members": [...], "totalItemCount": ... }`. |
| Current user's parties | `GET /api/sessionManager/v2/users/me/partySessions` emits both `v2PartySessions` and `v2UserPartySessions`. |
| Friends' parties | `GET /api/sessionManager/v2/friends/partySessions` filters visible parties by accepted friendship. |

An invitation is not membership. Invites are recipient-scoped and consumed during an authorized join. Rejoining an existing membership refreshes its current context instead of appending a duplicate member. Creating a new solo party replaces the account's stale solo party while preserving parties with other members.

Every member gets a 90-second voice-presence reconnect grace, including members that never opened a voice socket. Expired membership removes empty sessions. Explicit final-member leave removes the session immediately. Persisted event-sequence state is pruned when its member context no longer belongs to a live party. These server behaviors have local tests; latest console lifecycle coverage remains incomplete.

## Freedom native voice: FV01

The current native voice path is `/freedom/voice/party` over WSS. The companion diagnostic-room path is `/freedom/voice`. Browser WebRTC signaling is a separate `/freedom/events` mechanism. The old RTC bridge experiments are not the active native FV01 route.

The first text frame is `{"type":"auth","token":"<CREDENTIAL>"}`. Success returns `{"type":"ready","accountId":"<ACCOUNT_ID>"}`. Then send `{"type":"joinParty","sessionId":"<PARTY_UUID>","muted":false}`. The backend authorizes membership and returns a `party` message with `sessionId`, `selfPeerId`, and `members`. Each member includes `peerId`, `accountId`, `onlineId`, and `muted`. A peer ID is 32 lowercase hex characters and changes on a new join.

The native party API and native voice WebSocket must share the same Node process and live party state. A shared database alone does not propagate immediate leave/kick events between independent instances.

On reconnect, authenticate again, join the current session again, and wait for a fresh roster before sending audio. Preserve local mute. A retry can supply `previousPeerId`; replacement of a still-connected peer is restricted to the same authenticated login session. A replaced client receives close code 4004 and must stop retrying. Party removal closes with 4003 and requires a new socket for a later join. Invalid/expired authentication closes with 4001.

FV01 has a fixed 24-byte header followed by 640 audio bytes:

| Offset | Bytes | Meaning |
| ---: | ---: | --- |
| 0 | 4 | ASCII `FV01`. |
| 4 | 1 | Version `1`. |
| 5 | 1 | Flags `0`. |
| 6 | 2 | Header size `24`, big-endian. |
| 8 | 16 | Binary sender peer ID. |
| 24 | 640 | 320 signed 16-bit little-endian mono samples at 16 kHz: one 20 ms frame. |

Send fifty frames per second. The implemented relay validates the fixed format, rate-limits messages, rejects spoofed sender IDs, and replaces sender identity with authenticated state before forwarding. Audio goes to other members only; ordinary relay operation does not echo it to the sender. Muted senders do not transmit. Invalid frame format closes with 1007; oversized frames use 1009. Slow peers are disconnected when queued output exceeds the configured bound.

PCM is approximately 256 kbit/s per sender before framing; FV01 adds 9.6 kbit/s before WebSocket/TLS/IP overhead. Codec negotiation is not implemented. Single-console audible echo was demonstrated experimentally; a real two-console full-duplex call is still unverified.

## Native cloud-save protocol: incomplete

The companion/raw-file save API and native Settings protocol are separate. A synthetic upload/download proves transport and storage for that API, not valid game-save restoration.

`GET /api/subscriptions/v2/users/me/premium?feature=cloudsavedata` expects `{ "authorization": true }` for an authorized bound Freedom console. This allowed Settings to progress beyond its subscription prompt. Its capacity screen still fails: no selection shows `Can't calculate space`, while selecting a save shows `Exceeded`. No real native save upload or restore was completed.

`GET /api/saveDataCloudOrganizer/v1/users/me/migration/eligibility` requires boolean `migrationEligible`. The source now returns `{ "migrationEligible": false }` because Freedom has no legacy migration. This final change passed focused local tests but was not deployed or console-tested before release preparation. The prior generic `{}` response failed the field contract; whether fixing it enables capacity discovery is unknown.

The inferred native list path is `GET /v1/users/me/apps`, optionally with `summaryOnly=true`. The source also recognizes its service-prefixed form. Root model fields are `maxDataSize`, `totalDataSize`, `lastSyncEndDateTime`, and `titlesList`. The two sizes parse as unsigned decimal 64-bit integers. The native client explicitly treats HTTP 404 as an empty account. Required nested fields and a successful populated 200 response remain unverified.

Adding capacity fields to `/saveDataCloudOrganizer/v1/users/me/investigation/apps` was an unvalidated experiment. Subsequent visits did not call that endpoint or the native list endpoint. Do not use that experiment as an established quota schema.

The title transaction begins with `PUT /v1/users/me/apps/{npTitleId}` and `X-Psn-Sync-Operation: begin`, plus `X-Psn-Sync-Revision`. Observed serializers name `lineageId`, `saveDateTime`, `uploadDataList`, and `deleteDataList`; another path also uses `deviceSyncId`. Each list descriptor names `dirName`, `contentType`, `revision`, optional `appTitleId`, and `fullSize`. Content type is `application/octet-stream`.

There are **two different revisions**: the title/sync revision is an unsigned 64-bit decimal value; each data revision is a 36-character UUID also sent as `X-Psn-Save-Data-Revision`. Store full-width decimal revisions as strings/BigInt where required; JavaScript numbers lose precision above their safe integer range. The inferred title response contains `syncRevision`, but native success status/type behavior still needs a wire trace.

Data transfers use `PUT /v1/users/me/apps/{npTitleId}/dir/{dirName}/sync/{syncRevision}/data`:

| `X-Psn-Partial-Upload` | Additional observed headers |
| --- | --- |
| `begin` | `X-Psn-Save-Data-Revision`, `X-Psn-Full-Binary-Content-Length`. Response reads upload ID and minimum/maximum binary content lengths. |
| `continue` | Upload ID, data revision, `X-Psn-Part-Number` beginning at 1, `X-Psn-Binary-Content-Length`, `Content-MD5`, binary body. |
| `end` | Upload ID, data revision, `X-Psn-Total-Part-Count`. |
| `abort` | Upload ID and data revision. |

`GET` on the same data path supports `Range`. `GET .../data/parts` includes `X-Psn-Partial-Upload-Id`; its parser has a 404-as-empty path. Successful parts response names include `dirInfo`, `parts`, `partNumber`, and `contentLength`, but nesting and types are unresolved. The local adapter therefore returns 501 for a known resumable stage rather than incorrectly claiming it has no parts.

The candidate store binds account, title, directory, sync revision, data revision, and declared length; stages multipart bytes; validates per-part length/checksum; and publishes only complete title transactions. Reads verify stored size and SHA-256 before opening a restore stream. Expired transactions reclaim staged bytes. Local tests include multipart transfer, range reads, isolation, stale revisions, and corruption rejection.

These candidate modules remain unmounted. The active compatibility fallback rejects unimplemented native writes with 501 and absent reads with 404. Finish the successful native response contracts and obtain a console upload/restore trace before enabling those routes. Keep a separate backup and preserve local-account ownership when testing real saves.

## Compatibility and continuation boundaries

Several console endpoints remain placeholders. Avoid inferring service completeness from empty arrays or generic 200 responses. The old Push2 transport, RTC bridge, built-in account-route experiments, and isolated probes are research material rather than a validated user workflow.

Use current source tests to check changes, then verify fresh sign-in and restart behavior on hardware. Caches previously concealed regressions. A clean-machine build, complete setup packaging, real two-console voice, and native save restore are the principal unfinished integration gates. No memory addresses, patch recipes, deployment hosts, credentials, or private captures are needed to use these protocol notes.
