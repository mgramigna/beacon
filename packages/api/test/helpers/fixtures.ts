import { Effect, Layer } from "effect";
import { NormalizedOutcomes } from "../../src/normalized-outcomes.ts";
import type { ServiceOutcomes } from "../../src/schema.ts";

/** Explicit synthetic outcomes, relative to each snapshot's final clock reference. */
export const layer = Layer.succeed(NormalizedOutcomes.Service, {
  prepare: Effect.fn("OfflineFixtures.prepare")(() =>
    Effect.succeed({
      select: (referenceAt: number): ServiceOutcomes => ({
        green_b_inbound: {
          state: "available",
          reasons: [],
          departures: [
            {
              source: "predicted",
              departureAt: referenceAt + 300,
              validatedAt: referenceAt,
              validUntil: referenceAt + 60,
              flags: [],
            },
          ],
        },
        green_b_outbound: { state: "empty", reasons: [], departures: [] },
        "65_inbound": { state: "unavailable", reasons: ["realtime_unavailable"], departures: [] },
      }),
      commit: Effect.fn("OfflineFixtures.commit")(() => Effect.void),
    }),
  ),
});

export * as OfflineFixtures from "./fixtures.ts";
