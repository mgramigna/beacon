# API acceptance and firmware handoff

This is the API gate for #46/#49. The board implementation consumes one breaking, strict `version: 1` contract at authenticated `GET /v1/snapshot`; there is no legacy compatibility path. The generated OpenAPI document and `src/schema.ts` define the contract. Checked-in JSON under `fixtures/` provides cross-language inputs.

## Requirement-to-test map

| Requirement                                                                                        | Acceptance evidence                                                                                                                                                                                  |
| -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Authentication and allowance run before acquisition; 401/429 errors are redacted and `no-store`    | `test/acceptance.test.ts` — “serves the real pipeline…”, “rejects excess…”, “authentication and allowance…”; `test/protection.test.ts`; `test/snapshot.test.ts` Web adapter and malformed-auth cases |
| Combined clock, transit, and independent weather outcomes                                          | `test/acceptance.test.ts` — real fixture pipeline, all four weather states, empty/unavailable transit, simulated NWS                                                                                 |
| Exact 30-minute refresh, one-hour stale, six-hour expiry, and period exhaustion                    | `test/nws-weather.test.ts` — caching/coalescing, exact boundaries, exhausted periods                                                                                                                 |
| Missing periods, malformed temporal data, null precipitation, and unchanged source update metadata | `test/nws-weather.test.ts` — malformed temporal cases, retained malformed refresh, repeated successful refresh                                                                                       |
| UTC-hour ordering across local midnight and DST                                                    | `test/snapshot.test.ts` — winter/summer and both DST transitions; `fixtures/snapshot-weather-time-boundary.json` preserves consecutive UTC periods across Boston local midnight                      |
| Cold failure, discovery/forecast hangs, bounded retries, cooldown, recovery, and concurrent misses | `test/nws-weather.test.ts` — separate eight-second hangs, retry exhaustion/recovery, acquisition coalescing; `test/acceptance.test.ts` — unavailable weather preserves useful clock/transit          |
| Provider discovery changes, cache guidance, and retained generations                               | `test/nws-weather.test.ts` — mapping rediscovery/recovery and refresh tests                                                                                                                          |
| Actual encoded response is at most 8,192 UTF-8 bytes                                               | `test/snapshot.test.ts` — maximal combined outcome through `SnapshotApplication` and the HTTP encoder                                                                                                |
| Optional gridpoint feels-like merges per hour and never degrades the hourly forecast               | `test/nws-weather.test.ts` — interval expansion, failed/malformed/off-origin gridpoint, hung gridpoint inside the deadline                                                                           |
| Strict field bounds and rejection of excess/invalid values                                         | `test/snapshot.test.ts`, `test/weather.test.ts`                                                                                                                                                      |
| Firmware fixtures: fresh, stale, unavailable, partial, extreme, and time boundary                  | `test/weather.test.ts` round-trips every file in `fixtures/` through the production `Snapshot` encoder                                                                                               |
| Transit evidence and weather failures remain independent                                           | `test/acceptance.test.ts`, plus transit suites `test/reconciled-outcomes.test.ts`, `test/retained-state.test.ts`, and `test/coordinated-refresh.test.ts`                                             |

## Operational policy

NWS acquisition is request-driven and instance-local. Point discovery is refreshed every 24 hours. Forecast data refreshes nominally every 30 minutes, or later when provider cache guidance requires it. A complete discovery/forecast/retry operation has an eight-second deadline, transient requests have two retries with exponential backoff, and failures have a 30-second cooldown. A valid retained generation becomes stale exactly one hour after `checkedAt` and unavailable exactly six hours after it, or sooner when no full upcoming period remains.

The endpoint captures its clock only after bounded acquisition completes. Weather failure does not renew or alter transit evidence and does not remove the clock. `checkedAt` records successful retrieval/revalidation; `sourceUpdatedAt` records provider metadata and is not advanced merely because the same forecast was downloaded again.

## Configuration and release handoff

Live mode requires `DEVICE_KEY`, `MBTA_API_KEY`, `WEATHER_LATITUDE`, `WEATHER_LONGITUDE`, and an identifying `NWS_USER_AGENT`. Coordinates stay server-side and provider URLs/contact data are excluded from tracing. The approved production point is an owner release decision; automated tests use synthetic coordinates and make no live calls.

Before board work starts, run from the repository root:

```text
bun run fmt:check
bun run lint
bun run typecheck
bun run test
```

Hardware latency and display legibility are release checks, not API acceptance requirements.
