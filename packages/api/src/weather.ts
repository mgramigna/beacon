import { Context, Effect, Layer } from "effect";
import type { WeatherOutcome } from "./schema.ts";

/** A request-local weather view. Acquisition finishes before the shared snapshot
 * clock is captured; selection is pure and uses that clock. */
export interface Prepared {
  readonly select: (referenceAt: number) => WeatherOutcome;
}

export interface Interface {
  readonly prepare: () => Effect.Effect<Prepared>;
}

export class Service extends Context.Service<Service, Interface>()("beacon/Weather") {}

const period = (
  referenceAt: number,
  hour: number,
  temperature: number,
  precipitation: number | null,
) => {
  const startAt = Math.ceil(referenceAt / 3600) * 3600 + hour * 3600;
  return { startAt, endAt: startAt + 3600, temperature, precipitation };
};

const fixture = (state: WeatherOutcome["state"]): Layer.Layer<Service> =>
  Layer.succeed(Service, {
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
          const count = state === "partial" ? 3 : 6;
          return {
            ...common,
            sourceUpdatedAt: referenceAt - (state === "stale" ? 7200 : 600),
            periods: Array.from({ length: count }, (_, index) =>
              period(
                referenceAt,
                index,
                32 + index,
                state === "partial" && index === 1 ? null : index * 10,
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

export * as Weather from "./weather.ts";
