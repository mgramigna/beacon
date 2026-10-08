import { Context, DateTime, Effect, Layer, Schema } from "effect";
import { NormalizedOutcomes } from "./normalized-outcomes.ts";
import { RequestAllowance } from "./protection.ts";
import { Snapshot, SnapshotUnavailable } from "./schema.ts";
import { Weather } from "./weather.ts";

export interface Interface {
  readonly get: () => Effect.Effect<
    Snapshot,
    SnapshotUnavailable | RequestAllowance.TooManyRequests
  >;
}

export class Service extends Context.Service<Service, Interface>()("beacon/SnapshotService") {}

export const layerWithWeather = Layer.effect(
  Service,
  Effect.gen(function* () {
    const allowance = yield* RequestAllowance.Allowance;
    const outcomes = yield* NormalizedOutcomes.Service;
    const weather = yield* Weather.Service;

    const zone = yield* DateTime.zoneMakeNamedEffect("America/New_York").pipe(
      Effect.mapError(() => new SnapshotUnavailable()),
    );

    return Service.of({
      get: Effect.fn("SnapshotApplication.get")(function* () {
        // Device authentication has already accepted the request; the instance-local
        // allowance gates all acquisition before any transit or weather work.
        yield* allowance.take;

        const [preparedTransit, preparedWeather] = yield* Effect.all(
          [outcomes.prepare(), weather.prepare()],
          { concurrency: "unbounded" },
        );

        const now = yield* DateTime.now;
        const referenceAt = Math.floor(DateTime.toEpochMillis(now) / 1000);
        // Selection is synchronous and pure: no upstream work or second clock after capture.
        const services = preparedTransit.select(referenceAt);
        const selectedWeather = preparedWeather.select(referenceAt);
        // Retention evidence (reinstatements, identified exclusions, past-departure
        // protection, supported-date cleanup) applies after the pure selection, using
        // that selection's final reference instant.
        yield* preparedTransit.commit();

        const snapshot = yield* Schema.decodeUnknownEffect(Snapshot)(
          {
            version: 1,
            clock: {
              referenceAt,
              utcOffsetSeconds: DateTime.zonedOffset(DateTime.setZone(now, zone)) / 1000,
            },
            services,
            weather: selectedWeather,
          },
          { onExcessProperty: "error" },
        ).pipe(Effect.mapError(() => new SnapshotUnavailable()));

        // Check the actual UTF-8 JSON budget without truncation or fabricated outcomes.
        const json = yield* Schema.encodeEffect(Schema.fromJsonString(Snapshot))(snapshot).pipe(
          Effect.mapError(() => new SnapshotUnavailable()),
        );

        if (new TextEncoder().encode(json).byteLength > 8192)
          return yield* new SnapshotUnavailable();

        return snapshot;
      }),
    });
  }),
).pipe(Layer.provide(RequestAllowance.layer));

/** Offline-compatible default for focused transit tests; application roots use
 * layerWithWeather and provide their selected independent weather adapter. */
export const layer = layerWithWeather.pipe(Layer.provide(Weather.available));

export * as SnapshotApplication from "./snapshot.ts";
