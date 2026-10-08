import { Context, Effect, Layer, Ref } from "effect";
import { TestClock } from "effect/testing";
import { NormalizedOutcomes } from "../../src/normalized-outcomes.ts";
import { ServiceOutcomes } from "../../src/schema.ts";

export interface Interface extends NormalizedOutcomes.Interface {
  readonly calls: () => Effect.Effect<number>;
}

export class TestService extends Context.Service<TestService, Interface>()(
  "test/NormalizedOutcomes",
) {}

export const testLayer = (outcomes: ServiceOutcomes, advance = 0) =>
  testLayerWithSelect(() => outcomes, advance);

export const testLayerWithSelect = (select: NormalizedOutcomes.Prepared["select"], advance = 0) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const calls = yield* Ref.make(0);

      const service = TestService.of({
        prepare: Effect.fn("NormalizedOutcomes.Test.prepare")(function* () {
          yield* Ref.update(calls, (n) => n + 1);
          yield* TestClock.adjust(advance);

          return {
            select,
            commit: Effect.fn("NormalizedOutcomes.Test.commit")(() => Effect.void),
          };
        }),
        calls: Effect.fn("NormalizedOutcomes.Test.calls")(function* () {
          return yield* Ref.get(calls);
        }),
      });

      return Context.make(NormalizedOutcomes.Service, service).pipe(
        Context.add(TestService, service),
      );
    }),
  );

export * as NormalizedOutcomesFixture from "./normalized-outcomes.ts";
