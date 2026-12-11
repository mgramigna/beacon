import { expect, it } from "@effect/vitest";
import { Effect, Exit, Schema } from "effect";
import { readFile } from "node:fs/promises";
import { Snapshot, WeatherOutcome } from "../src/schema.ts";
import { Weather } from "../src/weather.ts";
import { DemoWeather } from "../src/demo/weather.ts";

const referenceAt = 1894708800;

for (const [state, layer, count] of [
  ["available", DemoWeather.available, 48],
  ["stale", DemoWeather.stale, 48],
  ["partial", DemoWeather.partial, 3],
  ["unavailable", DemoWeather.unavailable, 0],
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

      if (snapshot.weather.state === "available" || snapshot.weather.state === "stale")
        expect(snapshot.weather.periods).toHaveLength(48);
      expect(JSON.parse(json)).toEqual(JSON.parse(serverEncoded));
      expect(new TextEncoder().encode(serverEncoded).byteLength).toBeLessThanOrEqual(8192);
    }),
  );
}

it.effect("accepts the in-progress hour but rejects an ended hour at the snapshot clock", () =>
  Effect.gen(function* () {
    const weather = yield* Weather.Service;
    const selected = (yield* weather.prepare()).select(referenceAt + 1800);
    expect(selected.periods[0]?.startAt).toBe(referenceAt);
    const unavailable = { state: "unavailable", reasons: [], departures: [] };

    const snapshot = {
      version: 1,
      clock: { referenceAt: referenceAt + 1800, utcOffsetSeconds: -18000 },
      services: {
        green_b_inbound: unavailable,
        green_b_outbound: unavailable,
        "65_inbound": unavailable,
      },
      weather: selected,
    };

    expect(yield* Schema.decodeUnknownEffect(Snapshot)(snapshot)).toEqual(snapshot);
    expect(
      Exit.isFailure(
        yield* Effect.exit(
          Schema.decodeUnknownEffect(Snapshot)({
            ...snapshot,
            clock: { ...snapshot.clock, referenceAt: referenceAt + 3600 },
          }),
        ),
      ),
    ).toBe(true);
  }).pipe(Effect.provide(DemoWeather.available)),
);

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
      { ...valid, periods: [{ ...valid.periods[0], skyCover: 101 }, ...valid.periods.slice(1)] },
      { ...valid, periods: [{ ...valid.periods[0], skyCover: 50.5 }, ...valid.periods.slice(1)] },
      { ...valid, daylight: [{ startAt: referenceAt - 60, endAt: referenceAt + 60 }] },
      { ...valid, daylight: [{ startAt: referenceAt + 60, endAt: referenceAt + 49 * 3600 }] },
      { ...valid, daylight: [{ startAt: referenceAt + 60, endAt: referenceAt + 60 }] },
      {
        ...valid,
        daylight: [
          { startAt: referenceAt + 3600, endAt: referenceAt + 7200 },
          { startAt: referenceAt + 60, endAt: referenceAt + 120 },
        ],
      },
      {
        ...valid,
        daylight: Array.from({ length: 5 }, (_, index) => ({
          startAt: referenceAt + index * 3600,
          endAt: referenceAt + index * 3600 + 60,
        })),
      },
      {
        ...valid,
        state: "unavailable",
        periods: [],
        daylight: [{ startAt: referenceAt, endAt: referenceAt + 60 }],
      },
      { ...valid, secret: "excess" },
    ])
      expect(
        Exit.isFailure(
          yield* Effect.exit(
            Schema.decodeUnknownEffect(WeatherOutcome)(malformed, { onExcessProperty: "error" }),
          ),
        ),
      ).toBe(true);
  }).pipe(Effect.provide(DemoWeather.available)),
);
