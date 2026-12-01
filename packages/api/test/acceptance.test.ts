import { expect, it } from "@effect/vitest";
import { ConfigProvider, Deferred, Effect, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import { HttpClient, HttpClientRequest, HttpClientResponse, HttpServer } from "effect/http";
import { HttpApiMiddleware, HttpApiTest } from "effect/http-api";
import { DeviceAuth } from "../src/auth.ts";
import { SnapshotApi, SnapshotHandlersLive } from "../src/http.ts";
import { Pipeline } from "../src/pipeline.ts";
import { SnapshotApplication } from "../src/snapshot.ts";
import { FixtureTransport } from "../src/demo/mbta.ts";
import { Weather } from "../src/weather.ts";
import { DemoWeather } from "../src/demo/weather.ts";

/**
 * Cross-feature acceptance for #20: the finished pipeline (validated source
 * generations, shared refresh coordination, conditional revalidation, request
 * protection, authentication and final policy) behind the one authenticated
 * v1 application boundary, over the clock-relative fixture transport.
 * Everything runs offline with synthetic credentials and TestClock time.
 */

const key = "0123456789abcdef".repeat(4);

const referenceAt = Date.parse("2030-01-15T12:00:00Z") / 1000; // Boston 07:00 EST

interface ConfigOverrides {
  readonly MBTA_API_KEY?: string;
}

const config = (extra: ConfigOverrides = {}) =>
  ConfigProvider.layer(ConfigProvider.fromUnknown({ DEVICE_KEY: key, ...extra }));

const auth = DeviceAuth.layer.pipe(Layer.provide(config()));

type Transport = Parameters<typeof HttpClient.make>[0];

/** Fixture transport with observable upstream call and conditional counts. */
const countingFixture = () => {
  let calls = 0;
  let conditional = 0;

  const counted: Transport = (request, url) =>
    Effect.tap(FixtureTransport.transport(request, url), () =>
      Effect.sync(() => {
        calls++;

        if (request.headers["if-modified-since"] !== undefined) conditional++;
      }),
    );

  return {
    layer: Layer.succeed(HttpClient.HttpClient, HttpClient.make(counted)),
    calls: () => calls,
    conditional: () => conditional,
  };
};

const client = <A, E, R, EW = never>(
  outcomes: Layer.Layer<A, E, R>,
  credential: string | undefined,
  weather: Layer.Layer<Weather.Service, EW> = DemoWeather.available,
) =>
  HttpApiTest.groups(SnapshotApi, ["snapshot"]).pipe(
    Effect.provide([
      SnapshotHandlersLive.pipe(
        Layer.provide(SnapshotApplication.layer),
        Layer.provide(outcomes),
        Layer.provide(weather),
        Layer.provide(auth),
      ),
      auth,
      HttpServer.layerServices,
      HttpApiMiddleware.layerClient(DeviceAuth.Service, ({ request, next }) =>
        next(
          credential === undefined
            ? request
            : HttpClientRequest.setHeader(request, "authorization", `Bearer ${credential}`),
        ),
      ),
    ]),
  );

const fixtureApp = () => {
  const upstream = countingFixture();

  return { upstream, app: client(Pipeline.fixtureOutcomes(upstream.layer), key) };
};

it.effect("serves the real pipeline over the fixture transport and needs no MBTA key", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(referenceAt * 1000);
    const { upstream, app } = fixtureApp();
    const denied = yield* client(Pipeline.fixtureOutcomes(upstream.layer), undefined);
    const unauthorized = yield* denied.snapshot.get({ responseMode: "response-only" });
    expect(unauthorized.status).toBe(401);
    expect(upstream.calls()).toBe(0);

    const api = yield* app;
    const [body, response] = yield* api.snapshot.get({ responseMode: "decoded-and-response" });
    expect(response.status).toBe(200);
    expect(new TextEncoder().encode(yield* response.text).byteLength).toBeLessThanOrEqual(8192);
    expect(body.clock).toEqual({ referenceAt, utcOffsetSeconds: -18000 });
    expect(body.weather.state).toBe("available");
    expect(body.weather.periods).toHaveLength(48);

    for (const outcome of Object.values(body.services)) {
      // Ordinary V3-shaped predictions stay unresolved at the evidence gate:
      // the real pipeline serves scheduled fallback and says so.
      expect(outcome.state).toBe("available");
      expect([...outcome.reasons].sort()).toEqual([
        "invalid_records",
        "realtime_unavailable",
        "scheduled",
      ]);
      expect(outcome.departures).toHaveLength(3);

      for (const departure of outcome.departures) {
        expect(departure.source).toBe("scheduled");
        expect(departure.departureAt).toBeGreaterThanOrEqual(referenceAt);
        expect(departure.departureAt).toBeLessThanOrEqual(referenceAt + 5400);
      }
    }

    const cold = upstream.calls();
    expect(cold).toBe(12); // 3 prediction scopes + 9 dated timetable scopes

    const warm = yield* api.snapshot.get();
    expect(warm.services).toEqual(body.services);
    expect(upstream.calls()).toBe(cold); // nothing due within the refresh ages
  }),
);

for (const [state, weather, periodCount] of [
  ["available", DemoWeather.available, 48],
  ["stale", DemoWeather.stale, 48],
  ["partial", DemoWeather.partial, 3],
  ["unavailable", DemoWeather.unavailable, 0],
] as const) {
  it.effect(`serves deterministic ${state} weather through the authenticated boundary`, () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(referenceAt * 1000);
      const upstream = countingFixture();
      const api = yield* client(Pipeline.fixtureOutcomes(upstream.layer), key, weather);
      const [body, response] = yield* api.snapshot.get({ responseMode: "decoded-and-response" });
      expect(response.status).toBe(200);
      expect(body.clock).toEqual({ referenceAt, utcOffsetSeconds: -18000 });
      expect(body.weather.state).toBe(state);
      expect(body.weather.periods).toHaveLength(periodCount);

      // Weather degradation never contaminates independently useful transit.
      for (const outcome of Object.values(body.services)) expect(outcome.state).toBe("available");
    }),
  );
}

it.effect("serves normalized simulated NWS data through the authenticated API", () => {
  let weatherCalls = 0;

  const weatherTransport: Transport = (request, url) => {
    weatherCalls++;

    const body = url.pathname.startsWith("/points/")
      ? {
          properties: {
            forecastHourly: "https://api.weather.gov/gridpoints/BOX/70,76/forecast/hourly",
          },
        }
      : {
          properties: {
            updateTime: new Date((referenceAt - 600) * 1000)
              .toISOString()
              .replace(".000Z", ".123Z"),
            periods: Array.from({ length: 7 }, (_, index) => ({
              startTime: new Date((referenceAt + index * 3600) * 1000).toISOString(),
              endTime: new Date((referenceAt + (index + 1) * 3600) * 1000).toISOString(),
              temperature: 40 + index,
              temperatureUnit: "F",
              probabilityOfPrecipitation: {
                unitCode: "wmoUnit:percent",
                value: index === 1 ? null : index * 10,
              },
            })),
          },
        };

    return Effect.succeed(
      HttpClientResponse.fromWeb(request, new Response(JSON.stringify(body), { status: 200 })),
    );
  };

  const nws = Weather.layerWithOptions({
    latitude: 42.1,
    longitude: -71.2,
    userAgent: "Beacon acceptance (test@example.com)",
  }).pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, HttpClient.make(weatherTransport))));

  return Effect.gen(function* () {
    yield* TestClock.setTime(referenceAt * 1000);
    const upstream = countingFixture();
    const api = yield* client(Pipeline.fixtureOutcomes(upstream.layer), key, nws);
    const first = yield* api.snapshot.get();
    expect(first.weather.state).toBe("partial");
    expect(first.weather.periods).toHaveLength(7);
    expect(first.weather.sourceUpdatedAt).toBe(referenceAt - 600);
    expect(first.weather.periods[1]?.precipitation).toBeNull();
    expect(weatherCalls).toBe(2);

    for (const outcome of Object.values(first.services)) expect(outcome.state).toBe("available");
    yield* api.snapshot.get();
    expect(weatherCalls).toBe(2);
  });
});

it.effect("bounds a cold hung weather acquisition without losing transit or clock", () =>
  Effect.gen(function* () {
    const reached = yield* Deferred.make<void>();

    // Signal once the request is parked upstream so the deadline is armed before time advances.
    const hungTransport: Transport = () =>
      Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never));

    const hungWeather = Weather.layerWithOptions({
      latitude: 42.1,
      longitude: -71.2,
      userAgent: "Beacon acceptance (test@example.com)",
    }).pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, HttpClient.make(hungTransport))));

    yield* TestClock.setTime(referenceAt * 1000);
    const upstream = countingFixture();
    const api = yield* client(Pipeline.fixtureOutcomes(upstream.layer), key, hungWeather);
    const pending = yield* Effect.forkChild(api.snapshot.get());
    yield* Deferred.await(reached);
    yield* TestClock.adjust("8 seconds");
    const body = yield* Fiber.join(pending);
    expect(body.clock).toEqual({ referenceAt: referenceAt + 8, utcOffsetSeconds: -18000 });
    expect(body.weather.state).toBe("unavailable");
    expect(body.weather.periods).toEqual([]);

    for (const outcome of Object.values(body.services)) expect(outcome.state).toBe("available");
  }),
);

it.effect("revalidates cached timetable pages conditionally after the refresh age", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(referenceAt * 1000);
    const { upstream, app } = fixtureApp();
    const api = yield* app;
    yield* api.snapshot.get();
    expect(upstream.conditional()).toBe(0);
    yield* TestClock.adjust("1 hour");
    const later = yield* api.snapshot.get();

    for (const outcome of Object.values(later.services)) {
      expect(outcome.state).toBe("available");
      expect(outcome.departures).toHaveLength(3);
    }

    // Predictions re-read fresh (no representation validator); every timetable
    // page revalidates against its exact cached representation with a 304.
    expect(upstream.calls()).toBe(24);
    expect(upstream.conditional()).toBe(9);
  }),
);

it.effect("rejects excess authenticated polling before any upstream work", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(referenceAt * 1000);
    const { upstream, app } = fixtureApp();
    const api = yield* app;
    expect((yield* api.snapshot.get()).clock.referenceAt).toBe(referenceAt);

    const burst = yield* Effect.forEach(
      [1, 2, 3, 4],
      () => api.snapshot.get({ responseMode: "response-only" }),
      { concurrency: "unbounded" },
    );

    const rejected = burst.filter((response) => response.status === 429);
    expect(rejected).toHaveLength(1);
    expect(Number(rejected[0]?.headers["retry-after"] ?? 0)).toBeGreaterThanOrEqual(1);
    expect(upstream.calls()).toBe(12); // warm rejections never acquire outcomes
    yield* TestClock.adjust("15 seconds");
    expect((yield* api.snapshot.get()).version).toBe(1);
    expect(upstream.calls()).toBe(12); // refill grants without new upstream work
  }),
);

it.effect("authentication and allowance run before weather preparation", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(referenceAt * 1000);
    let preparations = 0;

    const observed = Layer.succeed(Weather.Service, {
      prepare: Effect.fn("ObservedWeather.prepare")(() =>
        Effect.sync(() => {
          preparations++;

          return {
            select: (at: number) => ({
              state: "unavailable" as const,
              provider: "nws" as const,
              units: { temperature: "fahrenheit" as const, precipitation: "percent" as const },
              checkedAt: at,
              expiresAt: at,
              periods: [],
            }),
          };
        }),
      ),
    });

    const upstream = countingFixture();
    const denied = yield* client(Pipeline.fixtureOutcomes(upstream.layer), undefined, observed);
    expect((yield* denied.snapshot.get({ responseMode: "response-only" })).status).toBe(401);
    expect(preparations).toBe(0);
    const api = yield* client(Pipeline.fixtureOutcomes(upstream.layer), key, observed);

    const responses = yield* Effect.forEach([1, 2, 3, 4, 5], () =>
      api.snapshot.get({ responseMode: "response-only" }),
    );

    expect(responses.filter((response) => response.status === 429)).toHaveLength(1);
    expect(preparations).toBe(4);
  }),
);

it.effect("engine scenario demonstrates dated prediction rules V3 cannot establish", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(referenceAt * 1000);
    const upstream = countingFixture();
    const api = yield* client(Pipeline.engineOutcomes(upstream.layer), key);
    const body = yield* api.snapshot.get();
    expect(body.clock).toEqual({ referenceAt, utcOffsetSeconds: -18000 });

    for (const outcome of Object.values(body.services)) {
      expect(outcome.state).toBe("available");
      // Predictions win their matching scheduled events; other gaps inside the
      // horizon are filled with explicit scheduled fallback.
      expect([...outcome.reasons].sort()).toEqual(["realtime_unavailable", "scheduled"]);
      expect(outcome.departures).toHaveLength(3);
      expect(outcome.departures.filter((d) => d.source === "predicted")).toHaveLength(2);
      expect(outcome.departures.filter((d) => d.source === "scheduled")).toHaveLength(1);

      for (const [index, departure] of outcome.departures.entries()) {
        if (index > 0)
          expect(departure.departureAt).toBeGreaterThan(
            outcome.departures[index - 1]?.departureAt ?? -Infinity,
          );
      }
    }
  }),
);

it.effect("all services empty upstream still returns 200 with a useful clock", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(referenceAt * 1000);

    const empty: Transport = (request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(JSON.stringify({ data: [], links: { next: null } }), { status: 200 }),
        ),
      );

    const api = yield* client(
      Pipeline.liveOutcomes(Layer.succeed(HttpClient.HttpClient, HttpClient.make(empty))).pipe(
        Layer.provide(config({ MBTA_API_KEY: "synthetic-mbta-key" })),
      ),
      key,
    );

    const body = yield* api.snapshot.get();
    expect(body.clock).toEqual({ referenceAt, utcOffsetSeconds: -18000 });

    for (const outcome of Object.values(body.services)) {
      expect(outcome).toEqual({ state: "empty", reasons: [], departures: [] });
    }
  }),
);

it.effect("all services unavailable upstream still returns 200 with a useful clock", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(referenceAt * 1000);

    const failing: Transport = (request) =>
      Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 500 })));

    const api = yield* client(
      Pipeline.liveOutcomes(Layer.succeed(HttpClient.HttpClient, HttpClient.make(failing))).pipe(
        Layer.provide(config({ MBTA_API_KEY: "synthetic-mbta-key" })),
      ),
      key,
    );

    const body = yield* api.snapshot.get();

    for (const outcome of Object.values(body.services)) {
      expect(outcome.state).toBe("unavailable");
      expect([...outcome.reasons].sort()).toEqual(["lookup_failed", "realtime_unavailable"]);
      expect(outcome.departures).toEqual([]);
    }
  }),
);
