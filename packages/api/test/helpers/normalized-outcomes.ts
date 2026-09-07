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
  Layer.effectContext(
    Effect.gen(function* () {
      const calls = yield* Ref.make(0);
      const service = TestService.of({
        acquire: Effect.fn("NormalizedOutcomes.Test.acquire")(function* () {
          yield* Ref.update(calls, (n) => n + 1);
          yield* TestClock.adjust(advance);
          return outcomes;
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
