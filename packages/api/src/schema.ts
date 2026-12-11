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

export const WeatherPeriod = Schema.Struct({
  startAt: UnixSeconds.annotateKey({
    description: "Inclusive UTC hour boundary in Unix seconds; divisible by 3600.",
  }),
  endAt: UnixSeconds.annotateKey({
    description: "Exclusive UTC hour boundary in Unix seconds; exactly 3600 seconds after startAt.",
  }),
  temperature: Schema.Int.check(Schema.isBetween({ minimum: -200, maximum: 200 })).annotate({
    description: "Forecast air temperature in integer degrees Fahrenheit.",
  }),
  precipitation: Schema.NullOr(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
  ).annotate({
    description:
      "Forecast precipitation probability in integer percent; null means unknown, never zero.",
  }),
  feelsLike: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: -200, maximum: 200 })),
  ).annotate({
    description:
      "NWS forecast apparent temperature (wind chill or heat index) in integer degrees Fahrenheit; absence means unknown.",
  }),
  symbol: Schema.optionalKey(Schema.Literals(["rain", "snow", "mix"])).annotate({
    description: "Precipitation named in the hourly forecast. Replaces skyCover for this hour.",
  }),
  skyCover: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
  ).annotate({
    description:
      "NWS forecast sky cover (opaque cloud fraction) in integer percent; absence means unknown.",
  }),
})
  .check(
    Schema.makeFilter(
      (period) =>
        period.startAt % 3600 === 0 &&
        period.endAt === period.startAt + 3600 &&
        (period.symbol === undefined || period.skyCover === undefined),
    ),
  )
  .annotate({ identifier: "WeatherPeriod" });

export interface WeatherPeriod extends Schema.Schema.Type<typeof WeatherPeriod> {}

export const DaylightInterval = Schema.Struct({
  startAt: UnixSeconds.annotateKey({
    description: "Inclusive instant the sun is up from, in Unix seconds.",
  }),
  endAt: UnixSeconds.annotateKey({
    description: "Exclusive instant the sun is up until, in Unix seconds; after startAt.",
  }),
})
  .check(Schema.makeFilter((interval) => interval.startAt < interval.endAt))
  .annotate({ identifier: "DaylightInterval" });

export interface DaylightInterval extends Schema.Schema.Type<typeof DaylightInterval> {}

export const WeatherOutcome = Schema.Struct({
  state: Schema.Literals(["available", "stale", "partial", "unavailable"]).annotate({
    description:
      "available: complete 48-period horizon; stale: retained usable forecast with old underlying data; partial: fewer periods or unknown values; unavailable: no usable periods. State is independent of transit.",
  }),
  provider: Schema.Literal("nws").annotate({
    description:
      "National Weather Service forecast source identity; not a current observation or warning feed.",
  }),
  units: Schema.Struct({
    temperature: Schema.Literal("fahrenheit"),
    precipitation: Schema.Literal("percent"),
  }),
  checkedAt: UnixSeconds.annotateKey({
    description: "When Beacon last checked this provider outcome, in Unix seconds.",
  }),
  sourceUpdatedAt: Schema.optionalKey(UnixSeconds).annotate({
    description:
      "Provider's underlying forecast update instant when supplied; absence means unknown.",
  }),
  expiresAt: UnixSeconds.annotateKey({
    description:
      "Exclusive display deadline. Clients must not display periods at or after this instant.",
  }),
  periods: Schema.Array(WeatherPeriod).check(Schema.isMaxLength(48)).annotate({
    description:
      "Zero to 48 consecutive, ascending UTC-hour forecast periods, including the in-progress hour when supplied. Each endAt is after referenceAt; the forecast horizon does not extend the display deadline.",
  }),
  daylight: Schema.optionalKey(
    Schema.Array(DaylightInterval).check(Schema.isMaxLength(4)),
  ).annotate({
    description:
      "Ascending, disjoint intervals when the sun is up at the forecast point, clipped to the periods' span. Other instants within that span are night. Absence means unknown; never present without periods.",
  }),
})
  .check(
    Schema.makeFilter((weather) => {
      if ((weather.state === "unavailable") !== (weather.periods.length === 0)) return false;

      if (weather.daylight !== undefined) {
        const spanStart = weather.periods[0]?.startAt;
        const spanEnd = weather.periods.at(-1)?.endAt;

        if (spanStart === undefined || spanEnd === undefined) return false;

        const contained = weather.daylight.every(
          (interval, index) =>
            interval.startAt >= (weather.daylight?.[index - 1]?.endAt ?? spanStart) &&
            interval.endAt <= spanEnd,
        );

        if (!contained) return false;
      }

      return weather.periods.every(
        (period, index) => index === 0 || weather.periods[index - 1]?.endAt === period.startAt,
      );
    }),
  )
  .annotate({
    identifier: "WeatherOutcome",
    description:
      "Independent deterministic NWS weather outcome. Optional fields are unknown when absent; nullable precipitation is unknown when null.",
  });

export interface WeatherOutcome extends Schema.Schema.Type<typeof WeatherOutcome> {}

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
  weather: WeatherOutcome,
})
  .check(
    Schema.makeFilter((snapshot) => {
      const { referenceAt } = snapshot.clock;
      const { weather } = snapshot;

      if (weather.checkedAt > referenceAt) return false;

      if (weather.sourceUpdatedAt !== undefined && weather.sourceUpdatedAt > weather.checkedAt)
        return false;

      if (weather.state !== "unavailable" && weather.expiresAt <= referenceAt) return false;

      return weather.periods.every((period) => period.endAt > referenceAt);
    }),
  )
  .annotate({
    identifier: "Snapshot",
    description:
      "Strict combined version 1 clock, transit and weather snapshot. HTTP 200 may contain any mix of transit outcomes and an independently unavailable weather outcome. Responses are no-store; source validation deadlines are preserved rather than renewed by snapshot selection.",
    examples: [
      {
        version: 1,
        clock: { referenceAt: 1736956800, utcOffsetSeconds: -18000 },
        weather: {
          state: "unavailable",
          provider: "nws",
          units: { temperature: "fahrenheit", precipitation: "percent" },
          checkedAt: 1736956800,
          expiresAt: 1736956800,
          periods: [],
        },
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
        weather: {
          state: "unavailable",
          provider: "nws",
          units: { temperature: "fahrenheit", precipitation: "percent" },
          checkedAt: 1736956800,
          expiresAt: 1736956800,
          periods: [],
        },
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
