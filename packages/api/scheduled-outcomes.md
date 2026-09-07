# Internal scheduled snapshot composition (#14)

`ScheduledOutcomes.layer` in `src/scheduled-outcomes.ts` provides `NormalizedOutcomes.Service` and requires `MbtaSource.Service`. Compose it explicitly with `MbtaSource.layer`, an injected non-retrying Effect `HttpClient`, and Config. The authenticated snapshot application and disposable Web handler are unchanged. Nothing automatically selects a real network transport or reads local secret files.

The primary acceptance suite, `test/scheduled-outcomes.test.ts`, supplies synthetic credentials and public-V3-shaped transport responses to the **real source adapter**, not preselected outcomes. TestClock drives deadlines and final-reference transitions. The Web smoke also uses injected offline transport; it covers the actual pre-response no-store handler that rc.112 HttpApiTest does not execute.

## Request-local acquisition and selection

- One five-second elapsed-work timeout covers queueing, HTTP and body traversal, with the original absolute deadline also passed to every adapter lookup. Cooperative transport interruption/cleanup requirements from `MbtaSource` remain applicable.
- Three lookup workers start prediction scopes first, then nine full-day timetable scopes. A hung prediction does not create a barrier for the other workers. Adapter pages are serial, so at most three HTTP requests (including body reads) run concurrently **within this request**, and 12 scopes × two pages means at most 24 cold HTTP requests. No retry, conditional request, cache or detached refresh is added.
- Timetables query explicit Boston calendar D−1/D/D+1 labels, without time filters. Calendar-label arithmetic handles DST without assuming Boston days last 24 hours. This bounded date policy is not a claim about maximum MBTA service-day duration.
- Completed independent scopes survive other scope failures/timeouts. Partial positive traversals are never selected and cannot establish a complete generation or empty coverage.
- Generation validation uses traversal-start seconds as a conservative lower bound, not the completion of the last page. Original `validatedAt + 86400` timetable deadlines never renew on selection. Eligibility is strict at expiry.
- Selection is synchronous/pure at the application's final integer reference instant. It rederives the supported date set, discards obsolete dates and does not fetch newly missing midnight coverage. Missing coverage degrades the outcome; usable independently acquired departures remain available.
- Each service selects up to three scheduled departures in inclusive `[referenceAt, referenceAt + 5400]`. Arrival timestamps never substitute for departures, explicit no-pickup is excluded, lists are not padded, duplicate identities do not duplicate departures, conflicting positive times are omitted, and distinct simultaneous events survive. Ordering is departure instant followed by deterministic full event key.
- Scheduled results carry `scheduled` and `realtime_unavailable`. Failed/missing required scopes add `lookup_failed`; malformed, scope-mismatched, unidentified or unknown-semantic evidence adds `invalid_records` while valid siblings survive.
- With no selected departures, `empty` requires complete, eligible timetable coverage and complete prediction coverage with no discarded/unresolved evidence. Otherwise the result is conservatively `unavailable`. Complete successful empty lookups can therefore be empty without degradation; zero surviving invalid records cannot fabricate empty coverage. Neither state asserts actual route operations.
- All three services may be unavailable while the authenticated endpoint still returns HTTP 200 with its useful clock. v1 fields, no-store, source deadlines and the actual 4096-byte UTF-8 JSON bound remain enforced by the existing application.

## Identity evidence report

**Supported:** a validated timetable's explicit query service day plus trip, concrete stop and stop sequence establishes its dated event identity. The source must match the fixed route/stop/direction/type scope. Dates are not derived from departure timestamps or opaque resource IDs.

**Unresolved:** public V3 predictions expose no authoritative dated trip instance. Every prediction fact—including positive, ADDED, NO_DATA and null-time CANCELLED/SKIPPED evidence—remains omitted and contributes `invalid_records`. A unique timetable candidate across all three dates still is not proof of prediction service day. No nearest-time, calendar-date, resource-ID or static-trip inference is used. In particular an unidentified cancellation does not suppress a trip or service broadly; independently identified timetable departures remain eligible scheduled fallbacks.

**Implication:** this composition cannot offer realtime predictions, reconcile them with schedules, or preserve identified cancellation/past-prediction history. Ordinary prediction identity requires an evidence-backed follow-up (or an explicitly owner-approved policy change), not an implementation heuristic. Synthetic dated engine scenarios in later reconciliation work must be labeled as proof inputs unavailable from the current V3 adapter.

## Boundaries and local credentials

This is a request-local internal composition, not the completed parent #11 application: no cache/coalescing, instance-wide concurrency, retained evidence, cooldowns, local request allowance, conditional validation or cross-instance continuity. Repeated requests each perform cold work. Do not expose it as a finished live API.

A loopback-only experimental real-MBTA runner is permitted by the owner but not included here; Node listener lifecycle and explicit fixture/live startup remain follow-up work. No live MBTA request was made for implementation or automated validation. A real smoke request still requires further owner confirmation.

`MBTA_API_KEY` is required by the source's Config layer; `DEVICE_KEY` is required by authentication (64 hexadecimal characters, 256 bits). Invalid or missing values fail closed without anonymous source access or disabled authentication. Examples and tests contain no real secrets. Repository `.gitignore` already ignores `.env*` except `.env.example`; `.env` contents were not examined. Do not paste, log or commit local credentials. Presence of a credential must never silently switch default tests/development to live mode.
