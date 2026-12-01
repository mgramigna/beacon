import { expect, it } from "@effect/vitest";
import { ConfigProvider, Effect, Layer } from "effect";
import { HttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import { DeviceAuth } from "../src/auth.ts";
import { NormalizedOutcomes } from "../src/normalized-outcomes.ts";
import { Pipeline } from "../src/pipeline.ts";
import { OfflineFixtures } from "./helpers/fixtures.ts";

const key = "0123456789abcdef".repeat(4);

interface ConfigOverrides {
  readonly DEVICE_KEY?: string | undefined;
  readonly MBTA_API_KEY?: string;
}

const config = (values: ConfigOverrides = {}) =>
  ConfigProvider.layer(ConfigProvider.fromUnknown({ DEVICE_KEY: key, ...values }));

const noUpstream = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make(() => Effect.die("no upstream during configuration")),
);

it.effect("selects offline fixtures at the final reference rather than preparation time", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(1894708800000);
    const outcomes = yield* NormalizedOutcomes.Service;
    const prepared = yield* outcomes.prepare();
    yield* TestClock.adjust("1 hour");

    for (const referenceAt of [1894712400, 1894716000]) {
      const selected = prepared.select(referenceAt);
      expect(selected.green_b_inbound.departures[0]).toEqual({
        source: "predicted",
        departureAt: referenceAt + 300,
        validatedAt: referenceAt,
        validUntil: referenceAt + 60,
        flags: [],
      });
      expect(prepared.select(referenceAt)).toEqual(selected);
    }
  }).pipe(Effect.provide(OfflineFixtures.layer)),
);

it.effect("a configured MBTA key alone keeps the default fixture mode", () =>
  Effect.gen(function* () {
    expect(yield* Pipeline.modeConfig).toBe("fixture");
  }).pipe(Effect.provide(config({ MBTA_API_KEY: "must-not-enable-live-data" }))),
);

for (const deviceKey of [undefined, "", "short", "g".repeat(64)]) {
  it.effect(`rejects invalid DEVICE_KEY ${String(deviceKey)}`, () =>
    Effect.gen(function* () {
      const error = yield* Layer.build(DeviceAuth.layer).pipe(Effect.scoped, Effect.flip);
      expect(error._tag).toBe("DeviceKeyConfigurationError");
    }).pipe(Effect.provide(config({ DEVICE_KEY: deviceKey }))),
  );
}

it.effect("live mode fails closed without upstream work when MBTA_API_KEY is missing", () =>
  Effect.gen(function* () {
    const error = yield* Layer.build(Pipeline.liveOutcomes(noUpstream)).pipe(
      Effect.scoped,
      Effect.flip,
    );

    expect(error._tag).toBe("MbtaSource.ConfigurationError");
  }).pipe(Effect.provide(config())),
);

for (const mbtaKey of ["", "   ", "ключ"] as const) {
  it.effect(`live mode fails closed for invalid MBTA_API_KEY (${JSON.stringify(mbtaKey)})`, () =>
    Effect.gen(function* () {
      const error = yield* Layer.build(Pipeline.liveOutcomes(noUpstream)).pipe(
        Effect.scoped,
        Effect.flip,
      );

      expect(error._tag).toBe("MbtaSource.ConfigurationError");
    }).pipe(Effect.provide(config({ MBTA_API_KEY: mbtaKey }))),
  );
}
