# Snapshot API

Authenticated Effect v4 `GET /v1/snapshot`, with an internal source-backed **scheduled-only** composition (#14) alongside the offline normalized fixture seam. This is **not a finished live transit system or production deployment**. Tests and default development remain offline. An explicit [experimental local scheduled smoke runner](./scheduled-smoke.md) is available via root `bun run smoke:scheduled`; it is not finished live mode.

## Local development (Node 24)

Install with `bun install`. Create `packages/api/.env` with restrictive permissions (`umask 077` before creating it):

```dotenv
DEVICE_KEY=<your independently generated nonproduction 64-hex-character key>
PORT=3000
```

Generate your own key with a cryptographically secure generator (for example `openssl rand -hex 32`); do not use test keys. `.env` files are ignored by Git; never commit or share them. Examples above are placeholders, not accepted credentials.

From the root, `bun run dev` includes the API watcher. For API only, run `bun run --filter @beacon/api dev`. From `packages/api`, `bun run start` starts without watch. The exact watcher invocation is `node --watch --experimental-strip-types --env-file-if-exists=.env src/dev.ts` under Node 24; Bun only orchestrates scripts. Changes to imported TypeScript files restart the listener. Restart manually after editing `.env`.

The listener binds only `127.0.0.1`. `PORT` is a validated integer from 0 through 65535 (default 3000); 0 selects an ephemeral port, printed at startup. SIGINT/SIGTERM and watch reload stop accepting connections and cancel active sockets/request bodies before disposing the application.

With the same key loaded into your shell locally, request:

```sh
curl --header "Authorization: Bearer ${DEVICE_KEY}" http://127.0.0.1:3000/v1/snapshot
```

Avoid shell tracing and verbose curl output, which can expose authorization headers. A 401 means the bearer key is absent or wrong. Excess authenticated polling is rejected with **429** and a `Retry-After` header before any transit work: each application instance allows four concurrent-allowance requests, refilled by one request every 15 seconds. Wait out the reported interval; invalid credentials stay 401 and never consume allowance or touch cached data. Missing/invalid server keys and invalid ports fail startup. Local HTTP is **not production HTTPS or safe credential transport over untrusted networks**; do not expose or forward this listener publicly.

The default development listener explicitly reports offline fixture mode. Fixtures are clock-relative normalized outcomes, not a transit-policy engine or source-backed integration. In this mode, `MBTA_API_KEY` is ignored, even when configured; no MBTA requests or key validation occur. Real upstream access requires the separate opt-in scheduled smoke command linked above. Finished live mode and refresh integration remain deferred.

## Composition

- `schema.ts`: v1 wire schemas, fixed service IDs, bounded vocabulary and arrays.
- `normalized-outcomes.ts`: `NormalizedOutcomes.Service.prepare()` completes upstream work and returns a request-local coherent `Prepared` view with a pure, synchronous `select(referenceAt)` function. The reference is integer Unix seconds, matching the wire clock. Selection must not read another clock, perform I/O, or mutate shared state; capture required state during preparation, not lazily from a mutable cache.
- `scheduled-outcomes.ts`: internal `ScheduledOutcomes.layer` implements the preparation/selection seam using the real `MbtaSource.Service`, reconciling only explicitly evidenced prediction identity. Explicitly provide `MbtaSource.layer`, `IdentityEvidence.v3Gate` and a non-retrying `HttpClient` transport plus configuration. See [scheduled composition and identity evidence](./scheduled-outcomes.md) for limits and deferred work.
- `identity-evidence.ts`: the fail-closed prediction service-day evidence gate. `v3Gate` is the live composition (V3 supplies no dated proof, so no live prediction is ever resolved); `synthetic` providers are clearly labeled engine-scenario proof inputs used by offline tests, never claims about live V3 fields. Reconciliation in `scheduled-outcomes.ts` therefore does **not** establish that ordinary live V3 predictions have a proven service day.
- `snapshot.ts`: `SnapshotApplication.Service.get()` awaits preparation, captures one final instant, derives Boston's `America/New_York` offset, and supplies the same `referenceAt` to selection and the serialized clock. It then validates outcomes and the actual encoded body budget. No upstream work is allowed after capture. Source timestamps, deadlines, reasons and flags are preserved, not renewed.
- `auth.ts`: `DeviceAuth.Service` HttpApi bearer middleware and `DeviceAuth.layer` configuration-backed implementation. Authentication runs before snapshot access, including future cached data.
- `protection.ts`: the instance-local device request allowance. `Allowance` grants capacity four, refilled by one request every 15 seconds, using the runtime clock so tests stay deterministic. `SnapshotApplication.layer` composes one allowance per application instance; authenticated requests consume it before outcome acquisition, rejected excess fails with `TooManyRequests` (HTTP 429 with `Retry-After`) and consumes nothing, and unauthorized requests never reach it.
- `http.ts`: `SnapshotApi`, group `snapshot`, endpoint `get`, and thin `SnapshotHandlersLive`.
- `web.ts`: `makeWebHandler(outcomesLayer, authLayer?)` returns an in-process Web `handler` and explicit async `dispose`. Finish requests and consume or cancel response bodies **before** disposal. There is no process-global runtime.

Service leaves self-export canonical namespaces; import `SnapshotApplication` from `./src/snapshot.ts`, `NormalizedOutcomes` from `./src/normalized-outcomes.ts`, and `DeviceAuth` from `./src/auth.ts`. Obtain application operations with `yield* SnapshotApplication.Service`; provide `SnapshotApplication.layer` with an explicit `NormalizedOutcomes.Service` implementation. The package index relays these same namespace identities.

The stateful test helper `test/helpers/normalized-outcomes.ts` exposes `NormalizedOutcomesFixture.testLayer(outcomes, advance?)` and `NormalizedOutcomesFixture.TestService` for preparation-count inspection. The helper also accepts a pure selector in place of static outcomes for synthetic final-reference scenarios. Both test and production tags share the same fixture instance.

Use `HttpApiTest.groups(SnapshotApi, ["snapshot"])` with real handlers, auth and fixture-backed application layers for deterministic Effect-native tests. Supply configuration via `ConfigProvider.layer(ConfigProvider.fromUnknown({ DEVICE_KEY: syntheticKey }))`. Do not forward a test clock into a separate Web runtime.

## Device key

`DEVICE_KEY` is required through `Config.redacted`: exactly **64 hexadecimal characters**, encoding 32 bytes / 256 bits. Upper- and lowercase hex encode the same key. Representation validation cannot establish randomness or entropy; provision a key generated from a cryptographically secure random source. Never use example or test keys on a device.

The only accepted credential location is `Authorization: Bearer <key>`. WebCrypto HMAC-SHA-256 `verify` performs the fixed-size MAC comparison; application code never compares secret strings. Configuration and authentication errors contain no secret or underlying error detail. Missing or invalid configuration fails layer acquisition closed. Only one key is accepted; replacement is downtime-tolerant, without overlap machinery.

Snapshot responses and endpoint authentication/application errors carry `Cache-Control: no-store`. Invalid normalized output produces a redacted whole-request failure rather than HTTP 200, truncation or invented outcomes; allowance exhaustion produces an empty 429 with `Retry-After` and no snapshot body. The actual encoded UTF-8 JSON is checked against 4096 bytes. All three services, including all-unavailable outcomes, can produce a useful clock.

## Deferred

Static normalized fixtures must already be valid at the controlled reference instant. The #14/#15 composition now implements request-local source acquisition, scheduled fallback, dated selection, validation expiry, bounds and evidence-gated prediction reconciliation with explicit dated engine scenarios. Retained exclusions across requests, refresh/cache coordination, conditional requests, instance-wide sharing/concurrency, cooldowns, deployment and hardware/TLS acceptance remain downstream requirements. Ordinary live V3 predictions still carry no proven service day; the endpoint is not yet a fully validated live prediction system. The opt-in scheduled smoke command is loopback-only and experimental; no production safeguards are waived.

From the repository root: `bun run typecheck`, `bun run lint`, `bun run fmt:check`, `bun run test` (not `bun test`).
