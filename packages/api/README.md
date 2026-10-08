# Snapshot API

Authenticated Effect v4 `GET /v1/snapshot` serving the strict combined v1 clock, transit, and weather contract, backed by the complete source-driven transit pipeline: validated MBTA source generations, instance-local refresh coordination with cooldowns and conditional revalidation, identity evidence and retained exclusions, final reconciliation/selection, request protection and authentication — all behind one application boundary. Default development runs the real pipeline over offline clock-relative fixtures; live MBTA access is an explicit opt-in. Weather is independent of transit: fixture modes use deterministic weather, while explicit live mode uses the cached NWS adapter. This is **not a production deployment or a fully validated live prediction system**: ordinary live V3 predictions still carry no proven service day (see [scheduled composition and identity evidence](./scheduled-outcomes.md)).

## Local development (Node 24)

Install with `bun install`. Create `packages/api/.env` with restrictive permissions (`umask 077` before creating it):

```dotenv
# Required in every mode: 64 hexadecimal characters (256 bits), nonproduction.
DEVICE_KEY=<your independently generated nonproduction key>

# Required only for BEACON_MODE=live. Absent in fixture/engine modes.
MBTA_API_KEY=<your MBTA developer key>
WEATHER_LATITUDE=<approved representative point latitude>
WEATHER_LONGITUDE=<approved representative point longitude>
# Printable identifying contact, as required by NWS (email or website).
NWS_USER_AGENT=Beacon weather (<your contact>)

# Optional: 0-65535, default 3000; 0 selects an ephemeral port (printed at startup).
PORT=3000

# Optional: fixture (default) | engine | live. See "Mode selection".
# BEACON_MODE=live
```

Generate keys with a cryptographically secure generator (for example `openssl rand -hex 32`); values above are placeholders, not accepted credentials. `.env` files are ignored by Git; never commit, share, or log them.

### Commands

| Command (root or `bun run --filter @beacon/api …`) | Mode                    | Needs `MBTA_API_KEY` |
| -------------------------------------------------- | ----------------------- | -------------------- |
| `dev`                                              | fixture (watch)         | no                   |
| `dev:engine`                                       | engine scenario (watch) | no                   |
| `dev:live`                                         | live (watch)            | **yes**              |
| `start` / `start:live`                             | same without watch      | no / **yes**         |

`bun run dev` at the root runs every workspace watcher. The exact listener invocation is `node --watch --experimental-strip-types --env-file-if-exists=.env src/server.ts` under Node 24; Bun only orchestrates scripts. Changes to imported TypeScript files restart the listener. Restart manually after editing `.env`. SIGINT/SIGTERM and watch reload stop accepting connections and cancel active sockets/request bodies before disposing the application; repeated start/stop must not leak handles. Hosted deployments use `src/index.ts` instead: a Web Standard `fetch` export over the same `web.ts` application composition. Vercel's runtime captures `listen()` calls to re-bind servers on an internal port and discards the callback, which the Effect adapter needs to resolve before attaching request handling — a hosted listener would accept connections and never answer — so hosting skips `listen()` entirely. Local and hosted behavior share the `applicationLayer`/pipeline compositions, not the serving mechanism.

The listener binds only `127.0.0.1`. A local HTTP listener is **not production HTTPS and is not safe credential transport over an untrusted network**; never expose or forward it publicly. Missing/invalid configuration fails startup closed with a nonzero exit.

### Mode selection

- **fixture (default)** — the real transit pipeline plus deterministic `available` weather over a clock-relative synthetic MBTA transport: full-day timetable pages per Boston D−1/D/D+1 with conditional `If-Modified-Since`/304 revalidation, and V3-shaped predictions that carry no service-day proof, exactly like the pinned live serializer. Needs no MBTA key, performs no external MBTA requests, and ignores any configured `MBTA_API_KEY`.
- **engine** — the same fixture transport, deterministic `partial` weather, plus a clearly labeled **synthetic dated-evidence provider** (trip identifiers embed a date). This demonstrates prediction precedence/uncertainty rules whose event identity the current public V3 facts cannot establish. It is a synthetic proof input, **never** a claim about live V3 payloads.
- **live** — the version-pinned MBTA V3 adapter and NWS hourly adapter, with `MBTA_API_KEY`, `WEATHER_LATITUDE`, `WEATHER_LONGITUDE`, `NWS_USER_AGENT`, and `DEVICE_KEY` read through Effect `Config`. The coordinates are one owner-approved representative point and are never logged. Missing or invalid live configuration fails closed before the listener opens; there is no silent fallback to fixtures. Presence of a key alone never selects live mode — the default stays fixture until `BEACON_MODE=live`.

The startup log names the mode; credentials are never printed.

### Requesting a snapshot

With the same key loaded into your shell locally:

```sh
curl --fail-with-body --header "Authorization: Bearer ${DEVICE_KEY:?set DEVICE_KEY securely first}" \
  http://127.0.0.1:3000/v1/snapshot
```

Avoid shell tracing and verbose curl output, which can expose authorization headers.

### API documentation

With the local server running, open:

- [Swagger UI](http://127.0.0.1:3000/docs) at `/docs` to browse the API and try requests.
- [OpenAPI JSON](http://127.0.0.1:3000/openapi.json) at `/openapi.json` to download the generated OpenAPI 3.1 contract for frontend tooling.

Use your configured port if different from 3000. Both documentation routes are intentionally public (no bearer key required) and generated from `SnapshotApi`; they do not fetch transit data. Snapshot requests still require authentication. For Swagger's **Authorize** dialog, enter only your local nonproduction device key; never share the key with the specification. Documentation routes do not remove the server's startup configuration requirements.

### Combined v1 weather contract

`weather` is always present and independent of `services`. Its `state` is `available`, `stale`, `partial`, or `unavailable`; provider identity is always `nws`; units are explicitly `fahrenheit` and `percent`. `checkedAt`, optional `sourceUpdatedAt`, and exclusive `expiresAt` are integer Unix seconds. Absence of `sourceUpdatedAt` means unknown. `periods` contains at most six consecutive UTC-hour ranges (`startAt` inclusive, `endAt` exclusive), integer Fahrenheit `temperature`, and integer 0–100 `precipitation` or `null` when unknown (never interpret null as zero). Unavailable weather has no periods but preserves clock and transit. Unknown keys, vocabulary, units, fractional/out-of-range values, non-hour boundaries, gaps, and overlong arrays are rejected rather than ignored or truncated.

Representative server-encoded responses for all weather states, extreme values, and a time boundary live in [`fixtures/`](./fixtures/) for later firmware tests. The complete encoded UTF-8 response remains limited to 4,096 bytes. See the auditable [API acceptance and firmware handoff](./acceptance.md) for requirement-to-test coverage and release policy.

## Troubleshooting

- **401** — the bearer key is absent, malformed, or wrong. Keys are exactly 64 hexadecimal characters. Invalid credentials never reach cached data or the MBTA; check that the server's `.env` and your shell agree, then restart the listener.
- **Local 429** — the instance-local allowance (capacity four, refilled by one request every 15 seconds) rejected excess authenticated polling **before** any transit work. The `Retry-After` header reports the wait. This is protection, not upstream state.
- **MBTA cooldown** — with `BEACON_MODE=live`, upstream 401/403 pauses MBTA authentication for five minutes and 429 pauses all MBTA requests until the usable `Retry-After`/reset (60 seconds fallback); ordinary failures cool down their lookup scope for 30 seconds. The snapshot still answers 200 with `realtime_unavailable`/`lookup_failed` degradation instead of forwarding the upstream status.
- **Scheduled/degraded results** — departures with `"source": "scheduled"` and `scheduled` in `reasons` come from timetables, not live tracking; `realtime_unavailable` plus `invalid_records` report that predictions existed but could not be used (today: no proven service day, see below). Stale-but-eligible cached data after a failed refresh is flagged `stale`.
- **Empty vs unavailable** — `empty` means sufficient successful, eligible coverage establishes no eligible departures in the 90-minute horizon. `unavailable` means insufficient reliable data (failed/missing/expired sources or unusable records); it is not an assertion that nothing is running.
- **Unresolved identity** — ordinary live V3 predictions are omitted and marked `invalid_records` because their service day cannot be proven; a unique timetable candidate join is not proof. See the [identity evidence report](./scheduled-outcomes.md#identity-evidence-report).

## Composition

- `schema.ts`: strict combined v1 wire schemas, fixed service IDs, explicit weather source/units/freshness, bounded vocabulary and arrays.
- `normalized-outcomes.ts`: `NormalizedOutcomes.Service.prepare()` completes upstream work and returns a request-local coherent `Prepared` view with a pure, synchronous `select(referenceAt)` function. The reference is integer Unix seconds, matching the wire clock. Selection must not read another clock, perform I/O, or mutate shared state; capture required state during preparation, not lazily from a mutable cache.
- `scheduled-outcomes.ts`: internal `ScheduledOutcomes.layer` implements the seam using the real `MbtaSource.Service`, with shared refresh coordination, retained evidence and exact policy. See [scheduled composition, retention and identity evidence](./scheduled-outcomes.md) for guarantees and limits.
- `mbta-source.ts`: the version-pinned MBTA adapter (bounds, conditional revalidation, redaction). `MbtaSource.layer` requires `MBTA_API_KEY` through Config and fails closed; `MbtaSource.layerWithKey` serves offline fixture compositions that own a synthetic, non-secret credential.
- `identity-evidence.ts`: the fail-closed prediction service-day evidence boundary. Fixture mode retains `v3Gate`; `synthetic` providers are explicitly engine-scenario-only. Live mode uses `gtfs-rt-evidence.ts` to acquire MBTA's public TripUpdates JSON and strictly join fresh dated trip/stop evidence to V3 facts. See [evidence policy and acquisition bounds](gtfs-rt-evidence.md).
- `demo/mbta.ts`: the clock-relative fixture transport (timetable pages per explicit day with Last-Modified/304 support; V3-shaped undated predictions) and the engine-scenario evidence provider.
- `pipeline.ts`: the three finished compositions — `fixtureOutcomes`, `engineOutcomes`, `liveOutcomes` — plus `modeConfig`/`modeOutcomes` for `BEACON_MODE` selection.
- `demo/weather.ts`: deterministic synthetic weather layers selected explicitly by fixture/engine modes and test helpers.
- `weather.ts`: independent weather service and the live NWS adapter. The adapter discovers `forecastHourly` through `/points`, rechecks that mapping every 24 hours, sends the identifying User-Agent and `application/geo+json` Accept header, strictly normalizes hourly Fahrenheit periods, and bounds provider bodies to 512 KiB. Its instance-local, request-driven cache refreshes no more often than 30 minutes (and honors longer provider cache guidance), coalesces concurrent callers, retries transient request failures with bounded exponential backoff, and applies one eight-second deadline to discovery, requests, body reads, and retries. Failed attempts cool down for 30 seconds. The last valid generation becomes stale after one hour and unavailable after six hours or loss of all full upcoming periods. Parallel instances and cold starts may duplicate acquisition; no shared or scheduled cache is promised.
- `snapshot.ts`: `SnapshotApplication.Service.get()` authenticates (middleware), takes the instance-local allowance, awaits transit and weather preparation, captures one final instant, derives Boston's `America/New_York` offset, and supplies the same `referenceAt` to selection and the serialized clock. It then validates outcomes and the actual encoded body budget. No upstream work is allowed after capture. Source timestamps, deadlines, reasons and flags are preserved, not renewed.
- `auth.ts`: `DeviceAuth.Service` HttpApi bearer middleware and `DeviceAuth.layer` configuration-backed implementation. Authentication runs before snapshot access, including cached data.
- `protection.ts`: the instance-local device request allowance: capacity four, refilled by one request every 15 seconds, using the runtime clock so tests stay deterministic. Rejected excess fails with `TooManyRequests` (HTTP 429 with `Retry-After`) and consumes nothing.
- `http.ts`: `SnapshotApi`, group `snapshot`, endpoint `get`, and thin `SnapshotHandlersLive`.
- `node.ts`: the scoped Node 24 listener; `serve({ outcomes, auth, weather })` builds the application before opening the socket, closes/stops accepting connections on scope exit, and awaits socket/body cleanup before application disposal. `serverLayer({ outcomes, auth, weather })` wraps the same listener as a launchable layer.
- `web.ts`: `applicationLayer({ outcomes, auth, weather })` requires explicit dependencies, with no synthetic defaults. `makeWebHandler(dependencies, { disableLogger? })` is the shared hosted/test constructor returning a Web `handler` and explicit async `dispose`. Request logging is disabled by default; the hosted entrypoint enables it. Finish requests and consume or cancel response bodies **before** disposal. There is no process-global runtime.
- `server.ts`: the local/`start` listener entrypoint mapping `BEACON_MODE` onto the pipeline compositions and launching the Node listener with `Layer.launch`.
- `index.ts`: the Vercel Functions hosting entrypoint — a Web Standard `fetch` export (request logging enabled) over `makeWebHandler`, with `BEACON_MODE` resolved through `Layer.unwrap` on the first request. The application layer builds lazily per function instance and stays alive across warm requests, preserving instance-local refresh coordination; a failed build is cached and every request rejects (fail closed).
- `test/helpers/fixtures.ts`: the normalized-outcomes fixture seam used by wire/auth/concurrency tests; it is not the dev default, which exercises the real pipeline. `test/helpers/application.ts` owns convenient synthetic snapshot, Web, and Node test setup. Shared `fixtures/*.json` remain the API/device wire contract fixtures.

Service leaves self-export canonical namespaces; import `SnapshotApplication` from `./src/snapshot.ts`, `NormalizedOutcomes` from `./src/normalized-outcomes.ts`, `Pipeline` from `./src/pipeline.ts`, and `DeviceAuth` from `./src/auth.ts`. Obtain application operations with `yield* SnapshotApplication.Service`; provide the single `SnapshotApplication.layer` with explicit `NormalizedOutcomes.Service` and `Weather.Service` implementations.

## Testing

Use `HttpApiTest.groups(SnapshotApi, ["snapshot"])` with real handlers, auth and composed pipeline layers for deterministic Effect-native tests; supply configuration via `ConfigProvider.layer(ConfigProvider.fromUnknown({ DEVICE_KEY: syntheticKey }))`. Do not forward a test clock into a separate Web runtime. `test/acceptance.test.ts` exercises cross-feature behavior through the authenticated boundary over the fixture transport; `test/node.test.ts` covers the real Node listener lifecycle on an ephemeral loopback port. All suites run offline with synthetic credentials and TestClock time; no automated test contacts MBTA.

`test/helpers/normalized-outcomes.ts` exposes `NormalizedOutcomesFixture.testLayer(outcomes, advance?)` and `NormalizedOutcomesFixture.TestService` for preparation-count inspection on wire-contract tests.

## Device key

`DEVICE_KEY` is required through `Config.redacted`: exactly **64 hexadecimal characters**, encoding 32 bytes / 256 bits. Upper- and lowercase hex encode the same key. Representation validation cannot establish randomness or entropy; provision a key generated from a cryptographically secure random source. Never use example or test keys on a device.

The only accepted credential location is `Authorization: Bearer <key>`. WebCrypto HMAC-SHA-256 `verify` performs the fixed-size MAC comparison; application code never compares secret strings. Configuration and authentication errors contain no secret or underlying error detail. Missing or invalid configuration fails layer acquisition closed. Only one key is accepted; replacement is downtime-tolerant, without overlap machinery.

Snapshot responses and endpoint authentication/application errors carry `Cache-Control: no-store`. Invalid normalized output produces a redacted whole-request failure rather than HTTP 200, truncation or invented outcomes; allowance exhaustion produces an empty 429 with `Retry-After` and no snapshot body. The actual encoded UTF-8 JSON is checked against 4096 bytes. All three services, including all-unavailable outcomes, produce a useful clock with HTTP 200.

## Deferred

Production hosting acceptance (the `src/index.ts` fetch-export entrypoint targets Vercel's Node.js runtime; limits such as multiple instances' independent allowances and cold starts are unvalidated), production HTTPS, DNS/certificates, secrets management, rollback/rotation, Matrix Portal S3 firmware and hardware validation, live identity/DST/capacity proof, and new transit policy remain explicitly out of scope. Ordinary live V3 predictions still carry no proven service day; the endpoint is not yet a fully validated live prediction system, and enabling that requires an evidence-backed, owner-approved follow-up — never silent inference.

From the repository root: `bun run typecheck`, `bun run lint`, `bun run fmt:check`, `bun run test` (not `bun test`).
