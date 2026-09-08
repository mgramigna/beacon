import { Schema } from "effect";

const UnixSeconds = Schema.Int.check(
  Schema.isBetween({ minimum: -8640000000000, maximum: 8640000000000 }),
).annotate({
  identifier: "UnixSeconds",
  description:
    "Integer seconds since the Unix epoch (UTC), not milliseconds; within JavaScript Date's representable range.",
});
export const Departure = Schema.Struct({
  departureAt: UnixSeconds.annotateKey({
    description:
      "Boarding departure instant in Unix seconds, never an arrival-only time. Does not identify an event or establish its service day.",
  }),
  source: Schema.Literals(["predicted", "estimated", "scheduled"]).annotate({
    description:
      "predicted: eligible identified prediction; estimated: route 65 prediction with departure uncertainty 300; scheduled: eligible timetable fallback, not live tracking. None guarantees operation or on-time service. Ordinary live V3 predictions currently lack proven service-day identity and are omitted; predicted/estimated behavior is exercised with synthetic dated engine evidence.",
  }),
  validatedAt: UnixSeconds.annotateKey({
    description:
      "Source generation validation instant in Unix seconds, conservatively taken at traversal start. Complete conditional revalidation may renew it; selection does not. Not a vehicle-observation timestamp or proof of prediction freshness.",
  }),
  validUntil: UnixSeconds.annotateKey({
    description:
      "Exclusive source eligibility deadline in Unix seconds: currently validatedAt + 120 for predictions/estimates or + 86400 for timetables. Ineligible at or after this instant; not an operating guarantee or vehicle-observation freshness deadline.",
  }),
  flags: Schema.Array(Schema.Literals(["stale", "delayed_uncertain"]))
    .check(Schema.isMaxLength(2), Schema.isUnique())
    .annotate({
      description:
        "Unique per-departure qualifiers. stale: retained, still-eligible prediction generation after a failed refresh, not expired data. delayed_uncertain: route 65 prediction with uncertainty 301; not a measured delay duration. Empty means no qualifiers, not guaranteed freshness.",
    }),
}).annotate({
  identifier: "Departure",
  description:
    "One eligible boarding departure at a fixed service's concrete stop, with explicit source and validation lifetime.",
});
export interface Departure extends Schema.Schema.Type<typeof Departure> {}

export const ServiceOutcome = Schema.Struct({
  state: Schema.Literals(["available", "empty", "unavailable"]).annotate({
    description:
      "available: one to three departures, possibly degraded. empty: sufficient complete, eligible coverage establishes no eligible departures in the 90-minute horizon. unavailable: no selected departures and insufficient reliable evidence. Neither empty nor unavailable asserts that the service is not running.",
  }),
  reasons: Schema.Array(
    Schema.Literals([
      "estimated",
      "scheduled",
      "stale",
      "delayed_uncertain",
      "realtime_unavailable",
      "lookup_failed",
      "invalid_records",
    ]),
  )
    .check(Schema.isMaxLength(7), Schema.isUnique())
    .annotate({
      description:
        "Unique service-level qualifiers, not an ordered severity scale: estimated/scheduled describe selected sources; stale denotes a retained eligible prediction generation after refresh failure; delayed_uncertain denotes uncertainty qualification (inspect departure flags; the current composer does not aggregate this flag here); realtime_unavailable means prediction coverage is missing/degraded or scheduled fallback is selected; lookup_failed means required coverage is missing, failed or expired; invalid_records means malformed, mismatched, unresolved or uninterpretable evidence was omitted. Reasons can coexist with available departures; absence of reasons is no operating guarantee.",
    }),
  departures: Schema.Array(Departure).check(Schema.isMaxLength(3)).annotate({
    description:
      "Up to three eligible departures in inclusive [clock.referenceAt, clock.referenceAt + 5400] Unix seconds, ordered by departure instant then full event identity. No padding; distinct simultaneous events may share a timestamp. Nonempty exactly when state is available.",
  }),
})
  .check(
    Schema.makeFilter(
      (outcome) => (outcome.state === "available") === outcome.departures.length > 0,
    ),
  )
  .annotate({
    identifier: "ServiceOutcome",
    description:
      "Independent outcome for one fixed service. Degradation is represented in the body, not as a whole-request error.",
    examples: [
      {
        state: "available",
        reasons: ["scheduled", "realtime_unavailable", "invalid_records"],
        departures: [
          {
            departureAt: 1736957100,
            source: "scheduled",
            validatedAt: 1736956800,
            validUntil: 1737043200,
            flags: [],
          },
        ],
      },
      { state: "empty", reasons: [], departures: [] },
      { state: "unavailable", reasons: ["realtime_unavailable", "lookup_failed"], departures: [] },
    ],
  });
export interface ServiceOutcome extends Schema.Schema.Type<typeof ServiceOutcome> {}

export const ServiceOutcomes = Schema.Struct({
  green_b_inbound: ServiceOutcome.annotateKey({
    description: "Green-B inbound at concrete MBTA boarding stop 70120, direction_id 1.",
  }),
  green_b_outbound: ServiceOutcome.annotateKey({
    description: "Green-B outbound at concrete MBTA boarding stop 70121, direction_id 0.",
  }),
  "65_inbound": ServiceOutcome.annotateKey({
    description: "Route 65 inbound at concrete MBTA boarding stop 1272, direction_id 1.",
  }),
}).annotate({
  identifier: "ServiceOutcomes",
  description:
    "All three fixed services near Washington Street, Boston. Keys denote route/boarding-stop/direction combinations, not whole routes or parent stations. Each service can degrade independently.",
});
export interface ServiceOutcomes extends Schema.Schema.Type<typeof ServiceOutcomes> {}

export const Snapshot = Schema.Struct({
  version: Schema.Literal(1).annotate({ description: "Wire contract version; always 1." }),
  clock: Schema.Struct({
    referenceAt: UnixSeconds.annotateKey({
      description:
        "Final server reference instant in integer Unix seconds, captured after acquisition and shared by all service selection. Not response receipt time or source validation time.",
    }),
    utcOffsetSeconds: Schema.Int.check(
      Schema.isBetween({ minimum: -86400, maximum: 86400 }),
    ).annotate({
      description:
        "America/New_York offset from UTC in seconds at referenceAt (local = UTC + offset; normally -18000 or -14400). This is one instant's offset, not timezone rules: do not reuse it across DST transitions or infer a departure's service day from it. Use America/New_York timezone rules for other instants.",
      examples: [-18000, -14400],
    }),
  }).annotate({
    identifier: "SnapshotClock",
    description:
      "Server selection clock, still useful when every service is unavailable. Does not establish transit-observation freshness.",
  }),
  services: ServiceOutcomes,
}).annotate({
  identifier: "Snapshot",
  description:
    "Version 1 boarding-departure snapshot. HTTP 200 may contain any mix of available, empty and unavailable services, including all unavailable. Responses are no-store; source validation deadlines are preserved rather than renewed by snapshot selection.",
  examples: [
    {
      version: 1,
      clock: { referenceAt: 1736956800, utcOffsetSeconds: -18000 },
      services: {
        green_b_inbound: {
          state: "available",
          reasons: ["scheduled", "realtime_unavailable", "invalid_records"],
          departures: [
            {
              departureAt: 1736957100,
              source: "scheduled",
              validatedAt: 1736956800,
              validUntil: 1737043200,
              flags: [],
            },
          ],
        },
        green_b_outbound: { state: "empty", reasons: [], departures: [] },
        "65_inbound": {
          state: "unavailable",
          reasons: ["realtime_unavailable", "lookup_failed"],
          departures: [],
        },
      },
    },
    {
      version: 1,
      clock: { referenceAt: 1736956800, utcOffsetSeconds: -18000 },
      services: {
        green_b_inbound: {
          state: "unavailable",
          reasons: ["realtime_unavailable", "lookup_failed"],
          departures: [],
        },
        green_b_outbound: {
          state: "unavailable",
          reasons: ["realtime_unavailable", "lookup_failed"],
          departures: [],
        },
        "65_inbound": {
          state: "unavailable",
          reasons: ["realtime_unavailable", "lookup_failed"],
          departures: [],
        },
      },
    },
  ],
});
export interface Snapshot extends Schema.Schema.Type<typeof Snapshot> {}

export class SnapshotUnavailable extends Schema.TaggedError<SnapshotUnavailable>()(
  "SnapshotUnavailable",
  {},
  {
    identifier: "SnapshotUnavailable",
    description:
      "Whole-request snapshot construction or validation failure (HTTP 500), distinct from an individual service's unavailable outcome in a successful snapshot. Contains no upstream error detail.",
  },
) {}
