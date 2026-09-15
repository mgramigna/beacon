# Standalone date/time and hourly weather screen

Research against Beacon at `ab12e0c` and official weather-provider documentation. This is a feasibility note, not an implementation or provider commitment. No deployment, live Boston forecast validation, or physical display test was performed.

## Recommendation

Confirmed direction: add a **third standalone screen** to the existing board rotation: Green-B inbound → bus 65 inbound → date/time + hourly weather. A permanently displayed weather-only mode is out of scope. Interpret “snapshot” as a glanceable screen whose clock continues advancing locally, not a permanently frozen capture.

For this fixed Boston board, start with **National Weather Service (NWS)**, a server-side weather adapter/cache, and three upcoming hourly columns showing temperature and precipitation probability. No new board, weather sensor, GPS, or separate time service appears necessary. The substantial work is the weather contract/cache, safe firmware/API rollout, and legible 64×32 rendering—not drawing a clock.

## What Beacon already has

| Existing capability or constraint                                                                                                 | Consequence                                                                                                                                                                              |
| --------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| MatrixPortal S3, 64×32 HUB75 framebuffer, eight palette entries, compact 3×5 font. [R1, R2]                                       | Reuse the hardware and pixel renderer. Full weather prose or many hourly columns will not fit legibly.                                                                                   |
| Two screens rotate every eight seconds; outbound is validated but not displayed. [R1, R2]                                         | Add a screen concept rather than pretending weather is another transit Service. Three equal slots would revisit each Service every 24 rather than 16 seconds.                            |
| The API already returns Unix seconds and an Eastern offset, even when all transit Services are unavailable. [R3, R4]              | Date/time requires no new upstream API.                                                                                                                                                  |
| Accepted clock = `referenceAt + 3` seconds, advanced with wrap-safe monotonic ticks; no RTC is used. [R2]                         | Reuse the anchor, but the three-second safety margin is a departure-countdown policy, not precise wall-clock synchronization. Minute-only display is a better first target than seconds. |
| `_local_time` implements modern US DST rules for each instant, but returns only a clock string. [R2]                              | Add/test local civil date and weekday formatting; do not derive today's date from the transit service day or a fixed UTC offset.                                                         |
| Firmware requires exact top-level keys and `version == 1`; server and device enforce a 4,096-byte JSON budget. [R2, R3, R4]       | Adding a `weather` field to `/v1/snapshot` would break deployed firmware. Version the expanded contract and test actual encoded size.                                                    |
| Authenticated, fixed-origin transport with verified TLS, strict framing, no redirects, and 30-second normal polling. [R1, R2, R5] | Keep weather providers behind Beacon's API; do not add direct provider TLS/large JSON parsing to the device.                                                                             |
| Network fetch is synchronous in the display loop. [R6]                                                                            | The displayed frame freezes during a request, then catches up. A continuously ticking seconds display would need additional work; do not promise one.                                    |
| Configuration errors currently replace the entire display, and boot requires an accepted snapshot before time is anchored. [R2]   | Explicitly decide whether clock-only display should survive configuration errors; on offline cold boot, trustworthy time is not currently available.                                     |

## A layout that plausibly fits

The 3×5 font with one-pixel spacing allows 16 characters across 64 pixels. Start with five five-pixel text bands, not a large clock plus a full forecast table. [R2]

```text
TUE SEP 15       date, y=0
    9:41A       time, y=6
10A  11A  12P   hourly labels, y=14
68F  70F  72F   temperature, y=20
10%  20%  40%   precipitation probability, y=26
```

This is an illustrative layout, not today's weather or a tested pixel mockup. Use three roughly 21-pixel columns; each can hold five small characters. The final band ends at y=30. Centering and source credit still need a pixel prototype.

- Initial recommendation: next three **full** hourly periods, retain a larger bounded horizon for rollover. Including the current partial hour instead is a reasonable alternative, but must be deliberate.
- `F`, digits, and hour labels already exist. `%`, minus, and an unknown-value dash need glyphs; a degree sign is optional. Test negative and three-digit temperatures, 100%, midnight/noon, and missing values. [R2]
- Icons, wind, “feels like,” and long condition text do not all fit this layout. Choose fewer fields, alternate a band, or introduce another page rather than silently clipping.
- Reserve source identification, potentially in unused date/time-row space. NWS source text is easier to accommodate than a full attribution URL/licence treatment.
- A weather failure should preserve date/time and show a local `NO WEATHER` or `OLD WEATHER` state, not replace the transit screens with weather's outage.

## Provider options: documented facts

| Question     | NWS                                                                                                                                                                 | Open-Meteo                                                                                                                                                                               |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Coverage     | NWS forecast grids; suitable candidate for Boston, not a global solution. [N1]                                                                                      | Worldwide model-based forecasts. [O1]                                                                                                                                                    |
| Access       | Free/open data for any purpose; identifying `User-Agent` required. Docs mention future API keys but currently describe User-Agent access. [N1]                      | Free endpoint without a key for noncommercial use; commercial hosted access requires a subscription/customer endpoint and key. [O1–O3]                                                   |
| Hourly data  | `/points/{lat},{lon}` supplies `forecastHourly`, covering seven days. Temperature, precipitation probability, wind, short forecast, and period boundaries. [N1, N2] | Selected hourly temperature, apparent temperature, precipitation probability, weather code, day/night, wind, and more. `forecast_hours` bounds output relative to the current hour. [O1] |
| Time         | Point timezone plus explicit start/end date-time fields. Preserve offsets when parsing. [N2]                                                                        | Named/automatic timezone supported; epoch output is GMT+0. Prefer epoch instants and format in Boston's zone. [O1]                                                                       |
| Quotas       | Rate limit exists but is unpublished; designed for caching. [N1]                                                                                                    | Free terms: fewer than 10,000 calls/day, 5,000/hour, 600/minute; pricing also lists 300,000/month. Larger requests can count as multiple calls. [O2, O3]                                 |
| Attribution  | Generally public domain unless noted; do not imply endorsement or present modifications as official NWS material. [N3]                                              | CC BY 4.0 credit/licence requirements; provider explicitly requests a link next to displayed data. A physical board needs an intentional attribution treatment. [O4]                     |
| Availability | No quantified SLA established by the reviewed sources. [N1]                                                                                                         | Free service has no uptime guarantee; paid plans advertise a 99.9% uptime target. [O2, O3]                                                                                               |

**Why NWS first:** it covers the target location and avoids keys/commercial-plan decisions for the initial fields. Open-Meteo is attractive for worldwide support, compact selected-field responses, numeric condition codes, and direct apparent temperature. Neither was shown more accurate for this location by this research.

Important provider differences:

- NWS point-to-grid mappings can change; cache discovery but recheck `/points` periodically. Do not permanently hardcode an office/grid URL. [N1]
- NWS has feature-flagged quantitative-value transitions for temperature/wind. Its schema marks the icon field deprecated; avoid relying on remote icon URLs. [N1, N2]
- NWS `generatedAt` is forecast-response generation time, while `updateTime` describes the underlying data update. Neither is Beacon's fetch time. [N2]
- Open-Meteo temperature/weather code are instantaneous; hourly precipitation amount/probability refer to the **preceding hour**. Do not normalize its precipitation into a starting-hour NWS-style slot without handling that difference. [O1]
- Open-Meteo models update on differing schedules, and hourly values may be interpolated. Hourly forecast resolution does not promise an hourly model update. `generationtime_ms` is processing duration, not forecast issuance time. [O1, O5]
- Null precipitation probability is unknown, not 0%. Neither hourly forecast is a current weather observation or a severe-weather warning feed. [N1, N2, O1]

## Required implementation work

### 1. Weather acquisition and independent freshness

Add a bounded server-side provider adapter plus normalized weather outcome; keep it separate from MBTA reconciliation and transit evidence rules. Validate the configured point, periods, units, timestamps, numeric bounds, and missing values before publishing device data.

Recommendation: request-driven refresh initially around **30 minutes**, honoring provider cache guidance, with in-flight coalescing, timeout, bounded backoff, and a last-valid forecast. That is approximately 48 upstream forecast requests/day for one continuously warm cache, before retries/discovery. It is a proposed policy, not a provider-mandated interval.

The current device targets Vercel. [R5] Treat any process-local cache as best-effort: cold starts/parallel instances can duplicate work. A database or scheduled job is not required for the first iteration; durable/shared storage becomes relevant if cross-restart retention or coordinated refresh is a requirement. Do not couple upstream weather requests to every 30-second device poll.

Track **checked/retrieved at**, **source updated at when known**, and **period validity** separately. Suggested initial outage policy: mark weather old after one hour without successful validation, retain only usable upcoming periods, and hide cached weather after six hours or when coverage ends. Also detect unexpectedly old source updates where available; repeated downloads must not disguise old underlying forecasts. These thresholds need observation/tuning, not reuse of transit's two-minute grace period.

### 2. Versioned device contract and rollout

Prefer a new combined endpoint such as `/v2/snapshot`, leaving `/v1/snapshot` unchanged until old firmware is retired. A combined response keeps one authenticated device fetch/clock anchor. An alternative separate weather endpoint preserves v1 but requires independent device request scheduling and partial-failure handling; that is not automatically simpler.

Proposed weather content: explicit available/stale/unavailable state, provider, retrieval/source timestamps, display-expiry deadline, units, and a bounded set of hourly periods (e.g. six, displaying three). Each period needs UTC boundaries, temperature, nullable precipitation probability, and optionally a small normalized condition enum. This is a design sketch, not a final schema.

Weather timeout/absence should produce a weather outcome, not reject usable transit/time. Capture the shared response clock after any awaited acquisition, and keep upstream weather waits bounded so transit delivery is not held hostage. Internally cache forecast data—not the combined response clock. Preserve the existing no-store behavior for device snapshots. [R3, R4]

Measure the actual worst-case combined UTF-8 response against 4,096 bytes before committing to horizon/field counts; retaining that cap is preferable to raising it without hardware memory evidence. Server-first rollout, then updated device endpoint/validator, gives a safe compatibility path. Update API docs and fixtures along with the schema. [R2–R5]

### 3. Device screen and time handling

Generalize the existing Service-only rotation just enough to dispatch a clock/weather screen while keeping Service exhaustion/refetch logic transit-specific. Separate weather age from transit age and clock synchronization. Add local calendar formatting and the small missing glyph set; reuse the framebuffer and palette. [R2]

Decide whether to retain the existing +3-second anchor for simplicity or separate conservative countdown time from display time. Regressing/large-forward clocks are already rejected, but that is not a complete long-offline resynchronization policy. Test recovery rather than assuming a board clock is permanently accurate. [R2]

No NTP/RTC work is necessary for a minute-level clock after an accepted snapshot. Correct time immediately after an offline cold boot, seconds-accurate ticking, or an always-responsive clock during network requests would expand the scope.

### 4. Verification

- API fixture tests: available/partial/unavailable weather, schema changes/nulls, expiry, cache coalescing, timeout, retry, old source with successful fetch, and no contamination of transit outcomes.
- Contract tests: old v1 unchanged, new endpoint authenticated, worst-case byte budget, and accepted server fixtures decoded by firmware.
- Complete-frame device tests: rotation, every text band, missing/extreme values, weather-only degradation, hour rollover without fetch, local midnight/year boundary, both DST transitions, ticks wrap, clock jumps, offline boot/recovery, and blocking-fetch catch-up.
- Existing gates: `bun run fmt:check`, `bun run lint`, `bun run typecheck`, `bun run test`, and `python3 device/check.py`. Hardware acceptance should check memory, request latency, cold boot, stale behavior, brightness, and 5–15-foot legibility. Deployment requires owner authorization. [R1]

## Location/privacy and remaining decisions

Use an owner-approved representative point near the board; precise home coordinates or GPS permissions are unnecessary. Coordinates travel in provider URLs. Server-side requests avoid exposing the board's direct IP to the provider, but do not hide the requested location. Keep any paid API key server-side and redact coordinate/key-bearing URLs from logs. Open-Meteo describes IP/coordinate troubleshooting logging and a 90-day deletion period; NWS's general privacy policy describes request/IP logging, but API-specific retention was not established. [O2, N4]

Before implementation, confirm:

1. Rotation is confirmed. Is the existing eight-second dwell acceptable for the clock/weather page?
2. Boston neighborhood point, Fahrenheit, and 12-hour Eastern time?
3. Three upcoming hours with temperature + precipitation probability, or are condition icons/“feels like” essential?
4. Minute-level locally advancing clock, or a literal frozen snapshot/seconds-accurate clock?

Suggested sequence: deterministic pixel mockup → one live provider/normalization spike → versioned API/cache → firmware integration and failure tests → authorized hardware acceptance. No implementation changes or live board requests were made during this research.

## Sources

### Repository (inspected at `ab12e0c`)

- [R1] [Device README](../../device/README.md)
- [R2] [Controller, strict validator, clock, glyphs, and renderer](../../device/beacon_app.py)
- [R3] [Snapshot contract](../../packages/api/src/schema.ts) and [HTTP API](../../packages/api/src/http.ts)
- [R4] [Snapshot application and byte budget](../../packages/api/src/snapshot.ts)
- [R5] [Device transport and production URL](../../device/beacon_network.py)
- [R6] [Synchronous hardware loop](../../device/code.py)

### Official provider documentation (mutable; recheck before deployment)

- [N1] NWS API: https://www.weather.gov/documentation/services-web-api
- [N2] NWS schemas: https://api.weather.gov/openapi.json
- [N3] NWS reuse/disclaimer: https://www.weather.gov/disclaimer
- [N4] NWS privacy: https://www.weather.gov/privacy
- [O1] Open-Meteo forecast API: https://open-meteo.com/en/docs
- [O2] Open-Meteo terms/privacy: https://open-meteo.com/en/terms
- [O3] Open-Meteo pricing/quotas: https://open-meteo.com/en/pricing
- [O4] Open-Meteo attribution/licence: https://open-meteo.com/en/licence
- [O5] Open-Meteo model updates: https://open-meteo.com/en/docs/model-updates
