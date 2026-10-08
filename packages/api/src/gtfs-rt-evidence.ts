import { Clock, Effect, Layer, Schema, Scope, Stream, SynchronizedRef } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/unstable/http";
import { IdentityEvidence } from "./identity-evidence.ts";
import { ServiceDay } from "./mbta-source.ts";

const integer = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024));

const event = Schema.Struct({ time: Schema.optionalKey(integer) });

const Feed = Schema.Struct({
  header: Schema.Struct({
    gtfs_realtime_version: Schema.Literal("2.0"),
    incrementality: Schema.optionalKey(Schema.Literal("FULL_DATASET")),
    timestamp: integer,
  }),
  entity: Schema.Array(
    Schema.Struct({
      id: text,
      is_deleted: Schema.optionalKey(Schema.Literal(false)),
      trip_update: Schema.Struct({
        timestamp: Schema.optionalKey(integer),
        trip: Schema.Struct({
          trip_id: text,
          route_id: Schema.optionalKey(text),
          direction_id: Schema.optionalKey(Schema.Literals([0, 1])),
          start_date: Schema.optionalKey(text),
          start_time: Schema.optionalKey(text),
          schedule_relationship: Schema.optionalKey(text),
        }),
        vehicle: Schema.optionalKey(Schema.Struct({ id: Schema.optionalKey(text) })),
        stop_time_update: Schema.optionalKey(
          Schema.Array(
            Schema.Struct({
              stop_id: Schema.optionalKey(text),
              stop_sequence: Schema.optionalKey(integer),
              schedule_relationship: Schema.optionalKey(text),
              arrival: Schema.optionalKey(event),
              departure: Schema.optionalKey(event),
            }),
          ),
        ),
      }),
    }),
  ).check(Schema.isMaxLength(10000)),
});

class Unavailable extends Schema.TaggedError<Unavailable>()("GtfsRtEvidence.Unavailable", {}) {}

const unavailable = () => new Unavailable();

const fresh = (timestamp: number | undefined, now: number) =>
  timestamp !== undefined && timestamp <= now && now - timestamp < 120;

const unresolved = (reason: IdentityEvidence.UnresolvedReason): IdentityEvidence.Resolution => ({
  _tag: "Unresolved",
  reason,
});

/** Standard MBTA JSON, not enhanced JSON or the protobuf JSON mapping. See
 * ../gtfs-rt-evidence.md for source semantics and conservative join policy. */
export const layer = Layer.effect(
  IdentityEvidence.Service,
  Effect.gen(function* () {
    const client = HttpClient.withScope(yield* HttpClient.HttpClient);
    let generation: typeof Feed.Type | undefined;
    // Serialized refreshes coalesce across callers; failed attempts cool for 30s.
    const refreshedAt = yield* SynchronizedRef.make(-Infinity);

    const acquire = Effect.fn("GtfsRtEvidence.acquire")(function* (deadline: number) {
      const remaining = deadline - (yield* Clock.currentTimeMillis);

      if (remaining <= 0) return yield* unavailable();

      return yield* Effect.scoped(
        Effect.gen(function* () {
          const bodyScope = yield* Scope.Scope;

          return yield* Effect.scoped(
            Effect.gen(function* () {
              const response = yield* client.execute(
                HttpClientRequest.get("https://cdn.mbta.com/realtime/TripUpdates.json").pipe(
                  HttpClientRequest.acceptJson,
                ),
              );

              if (response.status !== 200) return yield* unavailable();
              let bytes = 0;
              let body = "";
              const decoder = new TextDecoder("utf-8", { fatal: true });
              const pull = yield* Stream.toPull(response.stream).pipe(Scope.provide(bodyScope));
              yield* Stream.fromPull(Effect.succeed(pull)).pipe(
                Stream.runForEach((chunk) =>
                  Effect.gen(function* () {
                    bytes += chunk.byteLength;

                    if (bytes > 8 * 1024 * 1024) return yield* unavailable();
                    body += yield* Effect.try({
                      try: () => decoder.decode(chunk, { stream: true }),
                      catch: unavailable,
                    });
                  }),
                ),
              );

              return yield* Effect.try({
                try: () => {
                  const json: unknown = JSON.parse(body + decoder.decode());

                  return Schema.decodeUnknownEffect(Feed)(json);
                },
                catch: unavailable,
              }).pipe(Effect.flatten);
            }),
          );
        }),
      ).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        Effect.timeoutOrElse({ duration: remaining, orElse: () => Effect.fail(unavailable()) }),
        Effect.mapError(unavailable),
      );
    });

    const refresh = Effect.fn("GtfsRtEvidence.refresh")((deadline: number) =>
      SynchronizedRef.updateEffect(refreshedAt, (previous) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;

          if (now >= deadline || now - previous < 30000) return previous;
          const next = yield* acquire(deadline).pipe(Effect.orElseSucceed(() => undefined));
          // Never retain a prior positive feed after a failed refresh.
          generation = next;

          return yield* Clock.currentTimeMillis;
        }),
      ),
    );

    const snapshot = (): IdentityEvidence.Interface["resolve"] => {
      const feed = generation;

      return (prediction, request) => {
        if (feed === undefined) return unresolved("missing");

        if (!fresh(feed.header.timestamp, request.referenceAt)) return unresolved("expired");

        const matches = feed.entity.filter(
          (entity) => entity.trip_update.trip.trip_id === prediction.identity.trip,
        );

        if (matches.length === 0) return unresolved("missing");

        // Even identical duplicate entities or different start_times/dates cannot
        // establish a single dated instance. Do not pick the freshest candidate.
        if (matches.length !== 1) return unresolved("conflict");
        const update = matches[0]?.trip_update;

        if (update === undefined) return unresolved("missing");

        if (
          !fresh(update.timestamp, request.referenceAt) ||
          update.timestamp === undefined ||
          update.timestamp > feed.header.timestamp
        )
          return unresolved("expired");
        const trip = update.trip;
        const source = prediction.source;

        if (
          trip.route_id !== source.relationships.route?.data?.id ||
          trip.direction_id !== source.attributes.direction_id ||
          (trip.schedule_relationship !== undefined &&
            trip.schedule_relationship !== "SCHEDULED") ||
          source.attributes.schedule_relationship != null ||
          (source.relationships.vehicle?.data != null &&
            source.relationships.vehicle.data.id !== update.vehicle?.id)
        )
          return unresolved("conflict");

        if (trip.start_time === undefined || !/^\d{2,}:[0-5]\d:[0-5]\d$/.test(trip.start_time))
          return unresolved("missing");
        const raw = trip.start_date;

        const day =
          raw !== undefined && /^\d{8}$/.test(raw)
            ? `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6)}`
            : "";

        if (!Schema.is(ServiceDay)(day)) return unresolved("missing");

        const stops = update.stop_time_update?.filter(
          (stop) => stop.stop_sequence === prediction.identity.stopSequence,
        );

        if (stops?.length !== 1) return unresolved("conflict");
        const stop = stops[0];

        if (
          stop === undefined ||
          stop.stop_id !== prediction.identity.stop ||
          (stop.schedule_relationship !== undefined && stop.schedule_relationship !== "SCHEDULED")
        )
          return unresolved("conflict");
        // IDs alone cannot correlate separate asynchronous V3/RT generations.
        // Require every supplied V3 event instant to agree exactly; no tolerance,
        // ID parsing, nearest-clock or unique-timetable-candidate heuristics.
        const arrival = source.attributes.arrival_time;
        const departure = source.attributes.departure_time;

        if (arrival == null && departure == null) return unresolved("missing");

        if (
          (arrival != null && Date.parse(arrival) / 1000 !== stop.arrival?.time) ||
          (departure != null && Date.parse(departure) / 1000 !== stop.departure?.time)
        )
          return unresolved("conflict");

        return {
          _tag: "Resolved",
          serviceDay: day,
          validUntil: Math.min(feed.header.timestamp, update.timestamp) + 120,
        };
      };
    };

    return IdentityEvidence.Service.of({
      refresh,
      snapshot,
      resolve: (prediction, request) => snapshot()(prediction, request),
    });
  }),
);

export * as GtfsRtEvidence from "./gtfs-rt-evidence.ts";
