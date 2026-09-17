import { expect, it } from "@effect/vitest";
import { Effect, Exit, Schema } from "effect";
import { readFile } from "node:fs/promises";
import { Snapshot, WeatherOutcome } from "../src/schema.ts";
import { Weather } from "../src/weather.ts";

const referenceAt = 1894708800;

for (const [state, layer, count] of [
  ["available", Weather.available, 6],
  ["stale", Weather.stale, 6],
  ["partial", Weather.partial, 3],
  ["unavailable", Weather.unavailable, 0],
] as const) {
  it.effect(`provides deterministic ${state} weather`, () =>
    Effect.gen(function* () {
      const weather = yield* Weather.Service;
      const prepared = yield* weather.prepare();
      const selected = prepared.select(referenceAt);
      expect(selected.state).toBe(state);
      expect(selected.periods).toHaveLength(count);
      expect(yield* Schema.decodeUnknownEffect(WeatherOutcome)(selected)).toEqual(selected);
      if (state === "partial") expect(selected.periods[1]?.precipitation).toBeNull();
    }).pipe(Effect.provide(layer)),
  );
}

for (const state of [
  "available",
  "stale",
  "partial",
  "unavailable",
  "extreme",
  "time-boundary",
] as const) {
  it.effect(`keeps the server-encoded ${state} firmware fixture inside the strict contract`, () =>
    Effect.gen(function* () {
      const url = new URL(`../fixtures/snapshot-weather-${state}.json`, import.meta.url);
      const json = yield* Effect.promise(() => readFile(url, "utf8"));
      const snapshot = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Snapshot))(json, {
        onExcessProperty: "error",
      });
      const serverEncoded = yield* Schema.encodeEffect(Schema.fromJsonString(Snapshot))(snapshot);
      if (state !== "extreme" && state !== "time-boundary")
        expect(snapshot.weather.state).toBe(state);
      expect(JSON.parse(json)).toEqual(JSON.parse(serverEncoded));
      expect(new TextEncoder().encode(serverEncoded).byteLength).toBeLessThanOrEqual(4096);
    }),
  );
}

it.effect("strictly rejects malformed weather boundaries, units, values and excess fields", () =>
  Effect.gen(function* () {
    const weather = yield* Weather.Service;
    const valid = (yield* weather.prepare()).select(referenceAt);
    for (const malformed of [
      { ...valid, provider: "unknown" },
      { ...valid, units: { temperature: "celsius", precipitation: "percent" } },
      { ...valid, periods: [...valid.periods, valid.periods[0]] },
      { ...valid, periods: [{ ...valid.periods[0], startAt: referenceAt + 1 }] },
      { ...valid, periods: [{ ...valid.periods[0], temperature: 1.5 }] },
      { ...valid, periods: [{ ...valid.periods[0], precipitation: -1 }] },
      { ...valid, secret: "excess" },
    ])
      expect(
        Exit.isFailure(
          yield* Effect.exit(
            Schema.decodeUnknownEffect(WeatherOutcome)(malformed, { onExcessProperty: "error" }),
          ),
        ),
      ).toBe(true);
  }).pipe(Effect.provide(Weather.available)),
);
