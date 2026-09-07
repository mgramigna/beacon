import { Context, DateTime, Effect, Layer, Schema } from "effect";
import { NormalizedOutcomes } from "./normalized-outcomes.ts";
import { Snapshot, SnapshotUnavailable } from "./schema.ts";

export interface Interface {
  readonly get: () => Effect.Effect<Snapshot, SnapshotUnavailable>;
}

export class Service extends Context.Service<Service, Interface>()("beacon/SnapshotService") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const outcomes = yield* NormalizedOutcomes.Service;
    const zone = yield* DateTime.zoneMakeNamedEffect("America/New_York").pipe(
      Effect.mapError(() => new SnapshotUnavailable()),
    );
    return Service.of({
      get: Effect.fn("SnapshotApplication.get")(function* () {
        const prepared = yield* outcomes.prepare();
        const now = yield* DateTime.now;
        const referenceAt = Math.floor(DateTime.toEpochMillis(now) / 1000);
        // Selection is synchronous and pure: no upstream work or second clock after capture.
        const services = prepared.select(referenceAt);
        // Retention evidence (reinstatements, identified exclusions, past-departure
        // protection, supported-date cleanup) applies after the pure selection, using
        // that selection's final reference instant.
        yield* prepared.commit();
        const snapshot = yield* Schema.decodeUnknownEffect(Snapshot)(
          {
            version: 1,
            clock: {
              referenceAt,
              utcOffsetSeconds: DateTime.zonedOffset(DateTime.setZone(now, zone)) / 1000,
            },
            services,
          },
          { onExcessProperty: "error" },
        ).pipe(Effect.mapError(() => new SnapshotUnavailable()));
        // Check the actual UTF-8 JSON budget without truncation or fabricated outcomes.
        const json = yield* Schema.encodeEffect(Schema.fromJsonString(Snapshot))(snapshot).pipe(
          Effect.mapError(() => new SnapshotUnavailable()),
        );
        if (new TextEncoder().encode(json).byteLength > 4096)
          return yield* new SnapshotUnavailable();
        return snapshot;
      }),
    });
  }),
);

export * as SnapshotApplication from "./snapshot.ts";
