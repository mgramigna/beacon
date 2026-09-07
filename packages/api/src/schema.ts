import { Schema } from "effect";

const UnixSeconds = Schema.Int.check(
  Schema.isBetween({ minimum: -8640000000000, maximum: 8640000000000 }),
);
export const Departure = Schema.Struct({
  departureAt: UnixSeconds,
  source: Schema.Literals(["predicted", "estimated", "scheduled"]),
  validatedAt: UnixSeconds,
  validUntil: UnixSeconds,
  flags: Schema.Array(Schema.Literals(["stale", "delayed_uncertain"])).check(
    Schema.isMaxLength(2),
    Schema.isUnique(),
  ),
});
export interface Departure extends Schema.Schema.Type<typeof Departure> {}

export const ServiceOutcome = Schema.Struct({
  state: Schema.Literals(["available", "empty", "unavailable"]),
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
  ).check(Schema.isMaxLength(7), Schema.isUnique()),
  departures: Schema.Array(Departure).check(Schema.isMaxLength(3)),
}).check(
  Schema.makeFilter((outcome) => (outcome.state === "available") === outcome.departures.length > 0),
);
export interface ServiceOutcome extends Schema.Schema.Type<typeof ServiceOutcome> {}

export const ServiceOutcomes = Schema.Struct({
  green_b_inbound: ServiceOutcome,
  green_b_outbound: ServiceOutcome,
  "65_inbound": ServiceOutcome,
});
export interface ServiceOutcomes extends Schema.Schema.Type<typeof ServiceOutcomes> {}

export const Snapshot = Schema.Struct({
  version: Schema.Literal(1),
  clock: Schema.Struct({
    referenceAt: UnixSeconds,
    utcOffsetSeconds: Schema.Int.check(Schema.isBetween({ minimum: -86400, maximum: 86400 })),
  }),
  services: ServiceOutcomes,
});
export interface Snapshot extends Schema.Schema.Type<typeof Snapshot> {}

export class SnapshotUnavailable extends Schema.TaggedError<SnapshotUnavailable>()(
  "SnapshotUnavailable",
  {},
) {}
