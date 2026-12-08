import { Effect, Layer } from "effect";
import type { WeatherOutcome } from "../schema.ts";
import { Weather } from "../weather.ts";

const period = (
  referenceAt: number,
  hour: number,
  temperature: number,
  precipitation: number | null,
  feelsLike?: number,
) => {
  const startAt = Math.floor(referenceAt / 3600) * 3600 + hour * 3600;

  const base = { startAt, endAt: startAt + 3600, temperature, precipitation };

  return feelsLike === undefined ? base : { ...base, feelsLike };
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

          return {
            ...common,
            sourceUpdatedAt: referenceAt - (state === "stale" ? 7200 : 600),
            periods: Array.from({ length: count }, (_, index) =>
              period(
                referenceAt,
                index,
                32 + index,
                state === "partial" && index === 1 ? null : (index % 11) * 10,
                // Partial weather also omits feels-like; absence means unknown.
                state === "partial" ? undefined : 25 + index,
              ),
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
