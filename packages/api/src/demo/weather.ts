import { Effect, Layer } from "effect";
import type { WeatherOutcome } from "../schema.ts";
import { Daylight } from "../daylight.ts";
import { Weather } from "../weather.ts";

/** Boston, so demo daylight matches the board's Eastern clock. */
const latitude = 42.3601;

const longitude = -71.0589;

const period = (
  referenceAt: number,
  hour: number,
  temperature: number,
  precipitation: number | null,
  supplemental: boolean,
) => {
  const startAt = Math.floor(referenceAt / 3600) * 3600 + hour * 3600;

  const base = { startAt, endAt: startAt + 3600, temperature, precipitation };

  // Partial weather omits supplemental gridpoint fields; absence means unknown.
  return supplemental ? { ...base, feelsLike: 25 + hour, skyCover: (hour * 13) % 101 } : base;
};

const fixture = (state: WeatherOutcome["state"]): Layer.Layer<Weather.Service> =>
  Layer.succeed(Weather.Service, {
    prepare: Effect.fn(`WeatherFixture.${state}.prepare`)(() =>
      Effect.succeed({
        select: (referenceAt: number): WeatherOutcome => {
          const common = {
            state,
            provider: "nws" as const,
            units: { temperature: "fahrenheit" as const, precipitation: "percent" as const },
            checkedAt: referenceAt - 60,
            expiresAt: referenceAt + (state === "stale" ? 900 : 3600),
          };

          if (state === "unavailable") return { ...common, periods: [] };
          const count = state === "partial" ? 3 : 48;

          const periods = Array.from({ length: count }, (_, index) =>
            period(
              referenceAt,
              index,
              32 + index,
              state === "partial" && index === 1 ? null : (index % 11) * 10,
              state !== "partial",
            ),
          );

          return {
            ...common,
            sourceUpdatedAt: referenceAt - (state === "stale" ? 7200 : 600),
            periods,
            daylight: Daylight.intervals(
              latitude,
              longitude,
              periods[0]?.startAt ?? referenceAt,
              periods.at(-1)?.endAt ?? referenceAt,
            ),
          };
        },
      }),
    ),
  });

export const available = fixture("available");

export const stale = fixture("stale");

export const partial = fixture("partial");

export const unavailable = fixture("unavailable");

export * as DemoWeather from "./weather.ts";
