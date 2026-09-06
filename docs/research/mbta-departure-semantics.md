# MBTA departure data and scheduled fallback

Research for [issue #2](https://github.com/mgramigna/beacon/issues/2). Inspected 2026-09-06, approximately 23:07–23:10 UTC (19:07–19:10 America/New_York). This establishes data semantics and implementation implications, **not product policy**.

## Evidence and confidence

Primary evidence: successful anonymous V3 API requests and MBTA's [API source](https://github.com/mbta/api/tree/06e58f51c24a45a5d25b436dbe1ca0f1886ae68f), pinned to the inspected commit. Source describes implementation/documentation, not a guarantee that production runs exactly that commit. Live observations are a single Sunday-evening snapshot, not an availability or freshness SLA. No full alerts were requested.

Source references used below:

- [P]: [prediction endpoint and schema](https://github.com/mbta/api/blob/06e58f51c24a45a5d25b436dbe1ca0f1886ae68f/apps/api_web/lib/api_web/controllers/prediction_controller.ex)
- [S]: [schedule endpoint and schema](https://github.com/mbta/api/blob/06e58f51c24a45a5d25b436dbe1ca0f1886ae68f/apps/api_web/lib/api_web/controllers/schedule_controller.ex)
- [A]: [authentication](https://github.com/mbta/api/blob/06e58f51c24a45a5d25b436dbe1ca0f1886ae68f/apps/api_web/lib/api_web/plugs/authenticate.ex)
- [R]: [API headers and errors](https://github.com/mbta/api/blob/06e58f51c24a45a5d25b436dbe1ca0f1886ae68f/apps/api_web/lib/api_web/router.ex), [production rate configuration](https://github.com/mbta/api/blob/06e58f51c24a45a5d25b436dbe1ca0f1886ae68f/apps/api_web/config/prod.exs)
- [M]: [conditional modification handling](https://github.com/mbta/api/blob/06e58f51c24a45a5d25b436dbe1ca0f1886ae68f/apps/api_web/lib/api_web/plugs/modified_since_handler.ex)
- [T]: [service-date calculation](https://github.com/mbta/api/blob/06e58f51c24a45a5d25b436dbe1ca0f1886ae68f/apps/parse/lib/parse/time.ex), [timezone conversion](https://github.com/mbta/api/blob/06e58f51c24a45a5d25b436dbe1ca0f1886ae68f/apps/parse/lib/parse/timezone.ex), [schedule date conversion and DST examples](https://github.com/mbta/api/blob/06e58f51c24a45a5d25b436dbe1ca0f1886ae68f/apps/api_web/lib/date_helpers.ex)

## Canonical stops and directions — verified

| Display context                       | Route     | Stop    | direction_id | Route direction / destination in snapshot |
| ------------------------------------- | --------- | ------- | ------------ | ----------------------------------------- |
| Washington Street B inbound           | `Green-B` | `70120` | `1`          | East / Government Center                  |
| Washington Street B outbound          | `Green-B` | `70121` | `0`          | West / Boston College                     |
| 65 inbound, Washington St @ Euston St | `65`      | `1272`  | `1`          | Inbound / Ruggles Station                 |

Sources: live [B route](https://api-v3.mbta.com/routes/Green-B), [65 route](https://api-v3.mbta.com/routes/65), [70120](https://api-v3.mbta.com/stops/70120), [70121](https://api-v3.mbta.com/stops/70121), [1272](https://api-v3.mbta.com/stops/1272), and the prediction/schedule observations below.

Both rail platforms have parent `place-wascm` (Washington Street, location_type 1). Platforms are location_type 0, vehicle_type 0. `70120` has platform_name `Park Street & North`; `70121` has `Boston College`; neither has a platform_code. The inbound platform label is **not** the trip's actual terminal. Stop `1272` is a distinct bus stop, vehicle_type 3, with no parent station; it is not part of `place-wascm`.

Filtering predictions or schedules by `place-wascm` expands to its children ([P], [S], observed). Explicit platform IDs avoid accidental station-wide mixing. Route direction names are route-specific: the B route says East/West, not Inbound/Outbound. Direction does not uniquely establish the destination of every trip.

## Predictions, schedules, and boarding semantics

Facts from [P] and [S]:

- `/predictions` provides predicted stop events; `/schedules` provides timetable events. Both have arrival_time and departure_time in ISO8601 with offset, trip/route/stop relationships, direction_id and stop_sequence.
- Predicted arrival is null at the first stop; departure is null at the last stop. Null timestamps must not become zero-minute countdowns. Arrival at a terminal does not establish an onward boarding departure.
- Arrival and departure can differ materially. The live inbound rail example has arrival `19:01:22` and departure `19:02:11`. Choosing a boarding countdown's treatment of dwell time remains product policy; the two fields are not interchangeable.
- Predictions have `trip_headsign`, an override when the headsign differs from the original. Included trips provide the original headsign. Schedules also expose `stop_headsign`. Preserve these distinctions rather than replacing them with a static route destination.
- `update_type` distinguishes `MID_TRIP`, `AT_TERMINAL`, and `REVERSE_TRIP`. A prediction can refer to a future trip served by a vehicle currently on another trip. Vehicle trip identity is therefore not the departure's trip identity.
- Schedule `pickup_type` and `drop_off_type` describe boarding/alighting restrictions. `timepoint=false` means an interpolated/approximate timetable point rather than an exact timepoint. The observed Washington Street and 1272 schedule entries had pickup_type 0 and timepoint false.
- Predictions default to revenue service in the inspected controller. The live payload calls the field `revenue`; the schema source calls its documented attribute `revenue_status`. This mismatch is a reason to validate the actual payload/API version before implementing a decoder.

### A prediction is not necessarily a live vehicle estimate

[P] documents mode-specific uncertainty semantics; do not interpret all values as generic error bars:

| Mode                | uncertainty          | Documented meaning                                                                  |
| ------------------- | -------------------- | ----------------------------------------------------------------------------------- |
| Bus / commuter rail | below 300 or omitted | Valid realtime prediction                                                           |
| Bus / commuter rail | 300                  | No realtime prediction; schedule-based, adjusted using historical travel times      |
| Bus / commuter rail | 301                  | Valid realtime prediction, but stalled/significantly delayed and less accurate      |
| Bus / commuter rail | above 301            | Likely invalid; MBTA documentation recommends neither prediction nor scheduled time |
| Subway / light rail | 60                   | Trip started                                                                        |
| Subway / light rail | 120                  | Trip not started; train awaiting departure at origin                                |
| Subway / light rail | 360                  | Trip not started; train completing previous trip                                    |

Both arrival_uncertainty and departure_uncertainty exist. Observed B predictions had 60 or 360; observed bus predictions had null. A bus value of 300 is **not** the literal `/schedules` time and must not be represented as confirmed live tracking. Whether/how to expose each confidence category remains a product decision.

### Cancellations and skipped stops

[P] documents `schedule_relationship`:

- `CANCELLED` (two Ls in V3, unlike GTFS-RT `CANCELED`): scheduled trip removed.
- `SKIPPED`: this scheduled stop is skipped.
- `NO_DATA`: no realtime information for this stop; not a cancellation.
- `ADDED`: extra trip beyond the schedule.
- `UNSCHEDULED`: running without an associated schedule.
- null: scheduled stop; **not** a freshness or operating guarantee.

Implications: merging by time alone can duplicate or misidentify departures. A matching key needs trip, concrete stop, and stop_sequence (and service date when retaining data across days). Retain negative evidence before filtering null/old times: a cancelled/skipped event must not be resurrected as an ordinary scheduled fallback. Added trips can legitimately lack schedule matches. `status` is a free-form status string, not a substitute for structured cancellation handling. Cancellation, skip and NO_DATA cases were verified in documentation, not witnessed in this live snapshot.

## Representative API observations

Requests were made without a key, using `curl -g` to avoid bracket expansion. Reproduce the snapshot's query shape (replace the historical date/time for current schedules):

```sh
curl -gsS 'https://api-v3.mbta.com/stops?filter[id]=70120,70121'
curl -gsS 'https://api-v3.mbta.com/routes/Green-B'
curl -gsS 'https://api-v3.mbta.com/routes/65'
curl -gsS 'https://api-v3.mbta.com/stops/1272'
curl -gsS -D - 'https://api-v3.mbta.com/predictions?filter[stop]=place-wascm,1272&filter[route]=Green-B,65&include=trip&sort=departure_time'
curl -gsS 'https://api-v3.mbta.com/schedules?filter[stop]=70120,70121,1272&filter[route]=Green-B,65&filter[date]=2026-09-06&filter[min_time]=19:00&filter[max_time]=21:00&include=trip&sort=departure_time'
```

These multi-value filters are sets, not paired route-stop tuples; partition/validate results by route, stop and direction. `filter[parent_station]` on `/stops` returned 400 Unsupported filter; use known IDs rather than that query.

Exact representative prediction resource from the 200 response:

```json
{
  "attributes": {
    "arrival_time": "2026-09-06T19:15:14-04:00",
    "arrival_uncertainty": null,
    "departure_time": "2026-09-06T19:15:14-04:00",
    "departure_uncertainty": null,
    "direction_id": 1,
    "last_trip": false,
    "revenue": "REVENUE",
    "schedule_relationship": null,
    "status": null,
    "stop_sequence": 6,
    "trip_headsign": null,
    "update_type": null
  },
  "id": "prediction-78984740-1272-6-65",
  "relationships": {
    "route": { "data": { "id": "65", "type": "route" } },
    "stop": { "data": { "id": "1272", "type": "stop" } },
    "trip": { "data": { "id": "78984740", "type": "trip" } },
    "vehicle": { "data": { "id": "y1852", "type": "vehicle" } }
  },
  "type": "prediction"
}
```

Selected response fields, all times EDT on 2026-09-06 (schedule and prediction requests were not atomic):

| Trip     | Stop / direction | Predicted departure  | Scheduled departure | Included trip headsign |
| -------- | ---------------- | -------------------- | ------------------- | ---------------------- |
| 77658584 | 70120 / 1        | 19:02:11             | 19:11:00            | Government Center      |
| 77658600 | 70121 / 0        | 19:10:36             | 19:08:00            | Boston College         |
| 78984740 | 1272 / 1         | 19:15:14             | 19:16:00            | Ruggles                |
| 77658604 | 70121 / 0        | 19:20:56             | 19:20:00            | Boston College         |
| 77658608 | 70121 / 0        | 19:35:55             | 19:31:00            | Boston College         |
| 78984685 | 1272 / 1         | 19:43:16             | 19:45:00            | Ruggles                |
| 77658593 | 70120 / 1        | absent from snapshot | 19:22:00            | Government Center      |

The prediction response contained ten events, including seven outbound B, one inbound B, and two inbound 65 events. The inbound B prediction was already in the past at response time; **a freshly received response can contain past events**. Absence of a prediction for scheduled trip 77658593 does not establish cancellation or on-time operation. The bounded schedule query returned 27 events. An earlier unbounded schedule query with page limit 12 returned morning entries, demonstrating that sort plus limit alone does not mean “next departures.”

## Several upcoming departures and explicitly marked fallback

Data implications, not a selected display algorithm:

1. Fetch enough events for each route/platform/direction, then evaluate times against a single current instant. A global page limit can starve one direction; preserve pagination where returned. There is no established fixed prediction horizon or guaranteed number of events in this research.
2. Keep source provenance per event: realtime prediction, schedule-based prediction, literal scheduled fallback, and cached/stale data are different facts. If timetable entries fill gaps, label them **Scheduled**, not live countdown estimates.
3. Reconcile trip/stop/sequence before selecting the first N events. A future schedule time for a trip whose prediction is already past is not evidence for a second departure. Retain cancellation/skipped evidence during this reconciliation.
4. Scheduled fallback says “planned at this time,” not “confirmed running,” “on time,” or “no disruption.” Exact merge rules, number of rows, confidence eligibility, fallback horizon, stale cutoff and wording remain open product decisions.

## Empty results, missing data, and disruptions

An empty successful prediction query means only that the endpoint returned no matching predictions. Plausible causes include an uncovered prediction horizon, missing realtime data, no active service, or disruption; the response does not disambiguate these. Schedules describe planned service, not observed operation ([P], [S]). Likewise, an empty schedule result can reflect the queried date/time/filter scope, not a network-wide assertion of no service.

HTTP/network failure, malformed data, 403, 429, empty 200 and a nonempty response with only unusable events are different technical states ([R]). Preserve these distinctions rather than converting them all to “no service.” `last_trip` is a useful per-prediction end-of-service indicator, not proof from its absence that more trips will run ([P]).

Without alerts, explicit CANCELLED/SKIPPED records, headsign overrides and changed/missing events can reveal limited consequences. They cannot reliably explain causes, affected spans, shuttle replacement, detours, station closures or expected restoration. Even absence of cancellations does not prove an undisrupted route. This scope cannot support a comprehensive disruption status; no alerts were consumed to explain the asymmetric snapshot.

## Freshness, polling, authentication, and limits

The prediction response headers were:

```text
HTTP/2 200
Date: Sun, 06 Sep 2026 23:07:12 GMT
Last-Modified: Sun, 06 Sep 2026 23:07:05 GMT
Cache-Control: max-age=0, private, must-revalidate
x-ratelimit-limit: 20
x-ratelimit-remaining: 14
x-ratelimit-reset: 1788736080
```

- No authentication was required for these reads. Anonymous requests are tracked by IP; `x-api-key` header or `api_key` query parameter authenticates a registered key; invalid keys receive 403 ([A]). Registration: <https://api-v3.mbta.com/register>.
- Inspected production defaults are 20 anonymous and 1,000 registered requests per 60 seconds ([R]); the observed anonymous limit was 20. Key-specific limits can differ. Treat response headers as operational evidence, not the default as an entitlement. `x-ratelimit-reset` is UTC epoch seconds; 429 means rate limited.
- Polling budget is aggregate: three requests every 15 seconds is 12/minute before schedule queries, retries or additional clients. Shared IPs/keys multiply that load. This is arithmetic, **not a prescribed cadence**. Batch requests, caching, bounded retries and respecting reset times affect feasibility. No mandatory polling interval or upstream freshness SLA was established.
- `If-Modified-Since` is supported by the modification handler and can yield 304 ([M]); that means unchanged resource data, not an empty event list. Do not assume conditional requests are free against rate limits.
- Last-Modified is resource/module modification metadata ([M]), not a per-prediction measurement timestamp. The prediction schema has no per-event observed-at timestamp ([P]). HTTP Date/receipt time, resource modification time, and actual vehicle observation age are different. A recent successful fetch cannot prove each prediction is fresh; neither does unchanged data alone prove an outage. The snapshot's already-past inbound prediction makes this distinction concrete.

## Service days, timezone, and midnight

[S] accepts an explicit active service `filter[date]`, plus min_time/max_time. Post-midnight times belonging to that service day use hours above 24: `min_time=24:00`, not a new day's `00:00`. Documentation explicitly warns that `00:00`–`02:00` does not retrieve the intended overnight service.

[T] converts times in `America/New_York`. The inspected service-date helper subtracts three elapsed hours before taking the local date (normally a 03:00 rollover; do not generalize blindly across DST). Schedule timestamps use GTFS-style local noon minus twelve hours as the base, then add service-day seconds; the source contains DST examples. Fixed UTC offsets and naïve local-midnight arithmetic are therefore unsafe.

Implications: compare returned offset-bearing timestamps as instants; format in America/New_York regardless of the display device's timezone. Use explicit service dates for reproducible schedule queries. A window spanning the service-day boundary may need more than one date, and cached identities must not conflate service days. Midnight/DST boundary responses were not live-tested in this session.

## Remaining uncertainties / handoff

- Single snapshot only: cancellation, skipped stop, NO_DATA, API outage, 429, 304 and DST behavior were not exercised live. Documentation-backed semantics are distinguished above from observations.
- The source/production API-version mismatch risk remains, particularly `revenue` naming and newer uncertainty fields. Pin/test the intended API version during implementation.
- No guaranteed prediction horizon, source-age SLA, or completeness guarantee was found. Missing predictions cannot establish no service or safe fallback on their own.
- Product choices still required: number of departures, dwell/countdown semantics, uncertainty handling, when scheduled fallback is eligible, stale-data limits, and honest empty/error/disruption wording. This report deliberately does not select them.
