import { expect, it } from "@effect/vitest";
import { Effect, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import { HttpClient, HttpClientResponse } from "effect/unstable/http";
import { Weather } from "../src/weather.ts";

const start = Date.parse("2030-01-15T12:00:00Z") / 1000;
const pointUrl = "https://api.weather.gov/points/42.1,-71.2";
const hourlyUrl = "https://api.weather.gov/gridpoints/BOX/70,76/forecast/hourly";
const otherHourlyUrl = "https://api.weather.gov/gridpoints/BOX/71,77/forecast/hourly";
type Transport = Parameters<typeof HttpClient.make>[0];

const points = (forecastHourly = hourlyUrl) => ({ properties: { forecastHourly } });
const forecast = (
  options: {
    readonly at?: number;
    readonly precipitation?: number | null;
    readonly updateTime?: string;
    readonly temperatureUnit?: string;
  } = {},
) => {
  const at = options.at ?? start;
  return {
    properties: {
      updateTime: options.updateTime ?? new Date((at - 600) * 1000).toISOString(),
      periods: Array.from({ length: 8 }, (_, index) => ({
        startTime: new Date((at + index * 3600) * 1000).toISOString(),
        endTime: new Date((at + (index + 1) * 3600) * 1000).toISOString(),
        temperature: 30 + index,
        temperatureUnit: options.temperatureUnit ?? "F",
        probabilityOfPrecipitation: {
          unitCode: "wmoUnit:percent",
          value:
            index === 1
              ? options.precipitation === undefined
                ? 10
                : options.precipitation
              : index * 10,
        },
      })),
    },
  };
};
type ResponseBody = ReturnType<typeof points> | ReturnType<typeof forecast>;
const response = (
  request: Parameters<Transport>[0],
  body: ResponseBody,
  headers: Record<string, string> = {},
) =>
  HttpClientResponse.fromWeb(request, new Response(JSON.stringify(body), { status: 200, headers }));
const setup = (transport: Transport) =>
  Weather.layerWithOptions({
    latitude: 42.1,
    longitude: -71.2,
    userAgent: "Beacon weather test (test@example.com)",
  }).pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, HttpClient.make(transport))));

it.effect("discovers, normalizes, caches, and coalesces NWS hourly forecasts", () => {
  const requests: Array<{
    readonly url: string;
    readonly headers: Readonly<Record<string, string>>;
  }> = [];
  const transport: Transport = (request, url) =>
    Effect.sync(() => {
      requests.push({ url: url.href, headers: request.headers });
      return response(request, url.href === pointUrl ? points() : forecast(), {
        "cache-control": "max-age=60",
      });
    });
  return Effect.gen(function* () {
    yield* TestClock.setTime(start * 1000);
    const weather = yield* Weather.Service;
    const prepared = yield* Effect.all(
      Array.from({ length: 5 }, () => weather.prepare()),
      {
        concurrency: "unbounded",
      },
    );
    const first = prepared[0]?.select(start);
    expect(first?.state).toBe("available");
    expect(first?.checkedAt).toBe(start);
    expect(first?.sourceUpdatedAt).toBe(start - 600);
    expect(first?.periods).toHaveLength(6);
    expect(requests.map(({ url }) => url)).toEqual([pointUrl, hourlyUrl]);
    expect(requests[0]?.headers.accept).toBe("application/geo+json");
    expect(requests[0]?.headers["user-agent"]).toContain("test@example.com");

    yield* TestClock.adjust("29 minutes");
    expect((yield* weather.prepare()).select(start + 29 * 60).checkedAt).toBe(start);
    expect(requests).toHaveLength(2);
    yield* TestClock.adjust("1 minute");
    const refreshed = (yield* weather.prepare()).select(start + 1800);
    expect(requests).toHaveLength(3);
    expect(refreshed.checkedAt).toBe(start + 1800);
    expect(refreshed.sourceUpdatedAt).toBe(start - 600);
  }).pipe(Effect.provide(setup(transport)));
});

it.effect("retains malformed refreshes, preserves null, then becomes stale and unavailable", () => {
  let malformed = false;
  let calls = 0;
  const transport: Transport = (request, url) =>
    Effect.sync(() => {
      calls++;
      if (url.href === pointUrl) return response(request, points());
      return response(
        request,
        malformed ? forecast({ temperatureUnit: "C" }) : forecast({ precipitation: null }),
      );
    });
  return Effect.gen(function* () {
    yield* TestClock.setTime(start * 1000);
    const weather = yield* Weather.Service;
    const initial = (yield* weather.prepare()).select(start);
    expect(initial.state).toBe("partial");
    expect(initial.periods[1]?.precipitation).toBeNull();

    malformed = true;
    yield* TestClock.adjust("1 hour");
    const refreshFiber = yield* Effect.forkChild(weather.prepare());
    yield* TestClock.adjust("2 seconds");
    const retained = (yield* Fiber.join(refreshFiber)).select(start + 3602);
    expect(retained.state).toBe("stale");
    expect(retained.checkedAt).toBe(start);
    expect(retained.periods[0]?.startAt).toBe(start + 2 * 3600);
    expect(calls).toBe(3); // malformed provider data is not retried

    yield* TestClock.adjust("5 hours");
    const expiryFiber = yield* Effect.forkChild(weather.prepare());
    yield* TestClock.adjust("2 seconds");
    expect((yield* Fiber.join(expiryFiber)).select(start + 6 * 3600 + 4).state).toBe("unavailable");
  }).pipe(Effect.provide(setup(transport)));
});

it.effect("recovers after failure and periodically rediscovers a changed mapping", () => {
  let discovery = 0;
  let failing = false;
  const urls: string[] = [];
  const transport: Transport = (request, url) => {
    urls.push(url.href);
    if (failing)
      return Effect.succeed(
        HttpClientResponse.fromWeb(request, new Response(null, { status: 503 })),
      );
    if (url.href === pointUrl) {
      discovery++;
      return Effect.succeed(
        response(request, points(discovery === 1 ? hourlyUrl : otherHourlyUrl)),
      );
    }
    return Effect.succeed(response(request, forecast({ at: start + (discovery - 1) * 86400 })));
  };
  return Effect.gen(function* () {
    yield* TestClock.setTime(start * 1000);
    const weather = yield* Weather.Service;
    yield* weather.prepare();
    failing = true;
    yield* TestClock.adjust("30 minutes");
    const failed = yield* Effect.forkChild(weather.prepare());
    yield* TestClock.adjust("2 seconds");
    expect((yield* Fiber.join(failed)).select(start + 1802).checkedAt).toBe(start);

    failing = false;
    yield* TestClock.adjust("30 seconds");
    expect((yield* weather.prepare()).select(start + 1832).checkedAt).toBe(start + 1832);
    yield* TestClock.adjust(86400_000 - 1832_000);
    yield* weather.prepare();
    expect(urls.filter((url) => url === pointUrl)).toHaveLength(2);
    expect(urls.at(-1)).toBe(otherHourlyUrl);
  }).pipe(Effect.provide(setup(transport)));
});

it.effect("bounds a hung whole acquisition at eight seconds", () => {
  const transport: Transport = () => Effect.never;
  return Effect.gen(function* () {
    yield* TestClock.setTime(start * 1000);
    const weather = yield* Weather.Service;
    const fiber = yield* Effect.forkChild(weather.prepare());
    yield* TestClock.adjust("8 seconds");
    const outcome = (yield* Fiber.join(fiber)).select(start + 8);
    expect(outcome.state).toBe("unavailable");
    expect(outcome.periods).toEqual([]);
  }).pipe(Effect.provide(setup(transport)));
});

it.effect("rejects unsafe configuration before making a provider request", () => {
  let calls = 0;
  const transport: Transport = (request) => {
    calls++;
    return Effect.succeed(response(request, points()));
  };
  const invalid = Weather.layerWithOptions({
    latitude: 91,
    longitude: -71.2,
    userAgent: "Beacon",
  }).pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, HttpClient.make(transport))));
  return Effect.gen(function* () {
    const exit = yield* Effect.exit(
      Effect.gen(function* () {
        yield* Weather.Service;
      }).pipe(Effect.provide(invalid)),
    );
    expect(exit._tag).toBe("Failure");
    expect(calls).toBe(0);
  });
});
