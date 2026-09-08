# Live dated prediction evidence

Owner-approved additional source: `https://cdn.mbta.com/realtime/TripUpdates.json`.
It is public; no V3 API key or device credential is sent to this host.

## Primary evidence

- [MBTA GTFS-Realtime documentation](https://github.com/mbta/gtfs-documentation/blob/master/reference/gtfs-realtime.md#json-feeds) explicitly lists this endpoint and says the JSON contains the same information as the standard Protobuf feed (`TripUpdates.pb`). MBTA's JSON uses snake_case fields, numeric integers, named string enums, and omitted optional fields. It is not the generic protobuf JSON mapping. The enhanced feed is not required.
- [GTFS-Realtime TripDescriptor](https://github.com/google/transit/blob/master/gtfs-realtime/spec/en/reference.md#message-tripdescriptor): `start_date` is the trip instance's start date, formatted YYYYMMDD; `start_time` additionally disambiguates frequency-based instances. Dates can differ from the civil date of a late/after-midnight departure. Route must agree with the trip's static route when supplied.
- [TripUpdate](https://github.com/google/transit/blob/master/gtfs-realtime/spec/en/reference.md#message-tripupdate): `timestamp` is the most recent measurement of vehicle progress used to estimate future stop times. [FeedHeader](https://github.com/google/transit/blob/master/gtfs-realtime/spec/en/reference.md#message-feedheader) timestamp is feed creation, not vehicle observation. Neither HTTP Last-Modified nor retrieval time substitutes for these fields.
- A public, unauthenticated feed GET during implementation returned a 3,618,354-byte full dataset with 1,521 entities, snake_case JSON, numeric timestamps, and Green-B descriptors carrying trip/route/direction/start_date/start_time and absolute stop arrival/departure seconds. This observation verifies shape, not availability or an upstream SLA. No local credentials were accessed.

## Conservative join (application policy, not an invented source guarantee)

`src/gtfs-rt-evidence.ts` supplies `IdentityEvidence.Service` in `Pipeline.liveOutcomes` only. Fixture mode retains `v3Gate`; engine mode retains labeled synthetic evidence.

Only a fully decoded FULL_DATASET may resolve identity. The V3 trip ID must identify exactly one entity in that dataset: duplicate entities, repeated instances, or conflicting dates fail closed, even if a timetable has one candidate. Require matching route, direction, concrete stop, stop sequence, and vehicle ID when V3 supplies one. Require a valid descriptor start date and start time. Require ordinary scheduled semantics (absent/default SCHEDULED), at least one V3 absolute event time, and exact equality for every arrival/departure time V3 supplies. No timestamp tolerance, nearest-event inference, opaque-ID parsing, or timetable-date inference is used. Exact event times correlate asynchronous source generations; they do not themselves supply the service day. Only `start_date` supplies that day.

Both feed creation and trip observation must be no older than 120 seconds (exclusive expiry) at final selection, neither may be in the future, and observation cannot postdate feed creation. Result `validUntil` is capped by evidence expiry as well as V3 generation expiry. A new HTTP fetch does not renew observation age. Missing fields, malformed dates, mismatches, stale observations, unsupported relationships, partial bodies, redirects, HTTP errors and invalid envelopes never authorize a positive prediction. Independently eligible schedules remain scheduled fallback.

V3 and the CDN are asynchronous: exact matching deliberately sacrifices availability when they disagree. Cancellation/SKIPPED/NO_DATA and added/unscheduled trips are not dated by this minimal provider; existing engine reconciliation remains available for explicitly dated evidence. An unidentified cancellation never suppresses a whole trip/service. Broader matching requires separately evidenced semantics, not weakening this join to trip ID alone.

## Acquisition bounds

One unauthenticated feed request is appended to the existing bounded refresh work. It uses the same instance-wide three HTTP permits (including streamed body reads) and the original five-second deadline; it creates no prediction-phase barrier and queues after V3 fallbacks. The cold live maximum becomes **25 requests** (24 V3 pages plus one feed), while fixture/engine remain 24. One-page synthetic tests observe 13 live requests. No retries or redirects; at most 8 MiB streamed UTF-8 body and 10,000 entities per generation. The bound exceeds the observed 3.45 MiB feed with room for growth; exceeding it fails closed.

A serialized instance-local refresh coalesces concurrent callers and limits completed acquisition attempts to once per 30 seconds, including failed attempts. Typed failed refreshes clear previous proof; incomplete/interrupted refreshes publish no new generation. Existing proof still expires against its original observation timestamps. There is no persistent feed cache, conditional renewal, or background task. The separate public feed uses its own 30-second failure cooldown, not the credentialed V3 auth/rate pause. No deployment, live authenticated V3 comparison, or hardware validation was performed.
