# MBTA source fixture evidence

The adapter tests are offline synthetic fixtures, not live compatibility evidence.
The inspected MBTA checkout `/tmp/beacon-mbta/api` was clean at
`06e58f51c24a45a5d25b436dbe1ca0f1886ae68f`.
All paths below are relative to that pinned [source](https://github.com/mbta/api/tree/06e58f51c24a45a5d25b436dbe1ca0f1886ae68f).

- `apps/api_web/lib/api_web/controllers/prediction_controller.ex`: route, stop,
  direction filters; at version 2021-01-09 prediction date is not a supported
  filter. Relationship and uncertainty descriptions are source evidence, not
  boarding eligibility rules. The controller defaults missing/invalid revenue
  filters to `REVENUE`; `apps/api_web/lib/api_web/params.ex` splits comma-separated
  values and accepts both `REVENUE` and `NON_REVENUE` in either order. Predictions
  explicitly request `filter[revenue]=REVENUE,NON_REVENUE` to preserve both, and
  pagination must retain that filter.
- `apps/api_web/lib/api_web/views/prediction_view.ex`: pinned-version attributes
  include `revenue`, both uncertainty fields, distinct arrival/departure,
  cancellation relationships, status, headsign override and last-trip evidence.
  Public prediction attributes contain no service day. IDs are opaque here.
- `apps/api_web/lib/api_web/controllers/schedule_controller.ex` and
  `views/schedule_view.ex`: explicit date, route/stop/direction filters; timetable
  pickup/drop-off, timepoint, stop headsign, trip/stop relationships and sequence.
  No min/max-time filters are sent by Beacon.
- `apps/api_web/lib/date_helpers.ex`: overnight and DST examples used in tests;
  timetable identity keeps the requested service day, not the timestamp date.
- `apps/api_web/lib/api_web/api_controller_helpers.ex`: pagination links retain
  query parameters and replace `page[offset]`; plain list rendering can omit
  pagination links. `apps/state/lib/state/pagination.ex` and
  `pagination/offsets.ex` describe null terminal next links.
- `docs/research/mbta-departure-semantics.md`: the three concrete service tuples
  and prior observed serializer example. This implementation makes no live calls.

Unknown enum values, malformed siblings, network/status failures, forged links,
stream caps, cancellation and deadlines are synthetic adversarial cases. They
establish adapter behavior only, not observed production behavior.

## Boundary decisions

- Results describe traversal, separately counting source records, malformed
  records and scope mismatches. Decoded mismatched records remain evidence with
  `scopeMatches: false`; unresolved identity is not silently discarded.
- Unknown semantic values stay in validated source fields and their field names
  appear in `uninterpreted`. No uncertainty/display/boarding classification occurs.
- Limits are two pages, 500 records **per page**, and 1 MiB streamed bytes per
  page. Record diagnostics retain at most 32 entries plus a terminal problem.
- A null next link establishes termination. Missing next links are accepted only
  for zero-record pages; missing links on nonempty pages cannot prove completion.
- `MBTA_API_KEY` is required via `Config.redacted`; empty, whitespace and
  non-header-safe values fail with a value-free configuration error. As with other
  Effect string config, providers may stringify scalar values. This validates
  local header safety, not remote key authenticity.
- The injected HttpClient must be a transport, without retry or redirect-following
  middleware. Fetch is forced to `redirect: manual`; other transports must expose
  redirects. The generic HttpClient interface cannot undo redirects/retries that
  a supplied implementation performs internally. Transport tracing is disabled
  within lookups to keep request-bearing infrastructure failures out of spans.
  Transports must participate in `HttpClient.withScope` (as `HttpClient.make`
  and Fetch do), have interruptible reads, and settle finalizers promptly after
  abort. An outer body scope and inner request scope ensure request abort runs
  before awaiting reader cancellation, without detached fibers. Offline `fromWeb`
  regressions make cancellation await abort on overflow, body deadline and caller
  interruption. Deadlines cannot guarantee termination of arbitrary hostile
  transport finalizers.
- Selected response header values are redacted against the configured key and
  capped at 256 characters. Raw transport causes, URLs, response bodies, resource
  IDs and schema error messages never appear in diagnostics. Source facts are
  domain evidence, not log-safe diagnostics.
- No cache, date selection, reconciliation, snapshot wiring or orchestration is
  introduced. Live pinned-version/schema compatibility remains an integration gate.
