import { DateTime, Effect, Layer, Schema } from "effect";
import { NormalizedOutcomes } from "./normalized-outcomes.ts";
import { ServiceOutcomes, SnapshotUnavailable } from "./schema.ts";

/** Explicit synthetic outcomes, relative to the Effect clock on every read. */
export const layer = Layer.succeed(NormalizedOutcomes.Service, {
  acquire: Effect.fn("OfflineFixtures.acquire")(function* () {
    const now = Math.floor(DateTime.toEpochMillis(yield* DateTime.now) / 1000);
    return yield* Schema.decodeUnknownEffect(ServiceOutcomes)({
      green_b_inbound: {
        state: "available",
        reasons: [],
        departures: [
          {
            source: "predicted",
            departureAt: now + 300,
            validatedAt: now,
            validUntil: now + 60,
            flags: [],
          },
        ],
      },
      green_b_outbound: { state: "empty", reasons: [], departures: [] },
      "65_inbound": { state: "unavailable", reasons: ["realtime_unavailable"], departures: [] },
    }).pipe(Effect.mapError(() => new SnapshotUnavailable()));
  }),
});

export * as OfflineFixtures from "./fixtures.ts";
