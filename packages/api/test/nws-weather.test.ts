import { expect, it } from "@effect/vitest";
import { Effect, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import { HttpClient, HttpClientResponse } from "effect/http";
import { Daylight } from "../src/daylight.ts";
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
      periods: Array.from({ length: 50 }, (_, index) => ({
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
              : (index % 11) * 10,
        },
      })),
    },
  };
};

const response = <Body>(
  request: Parameters<Transport>[0],
  body: Body,
  headers: Record<string, string> = {},
) =>
  HttpClientResponse.fromWeb(request, new Response(JSON.stringify(body), { status: 200, headers }));

const setup = (transport: Transport) =>
  Weather.layerWithOptions({
    latitude: 42.1,
    longitude: -71.2,
    userAgent: "Beacon weather test (test@example.com)",
  }).pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, HttpClient.make(transport))));

it.effect("uses the current hourly forecast wording for precipitation symbols", () => {
  const summaries = [
    "Chance Rain Showers",
    "Snow Likely",
    "Rain And Snow",
    "Cloudy",
    null,
    "Flurries",
  ];

  const hourly = forecast();

  const transport: Transport = (request, url) =>
    Effect.sync(() =>
      response(
        request,
        url.href === pointUrl
          ? points()
          : {
              properties: {
                ...hourly.properties,
                periods: hourly.properties.periods.map((period, index) => ({
                  ...period,
                  shortForecast: summaries[index],
                })),
              },
            },
      ),
    );

  return Effect.gen(function* () {
    yield* TestClock.setTime(start * 1000);
    const weather = yield* Weather.Service;
    const selected = (yield* weather.prepare()).select(start);
    expect(selected.periods.slice(0, 6).map((period) => period.symbol)).toEqual([
      "rain",
      "snow",
      "mix",
      undefined,
      undefined,
      "snow",
    ]);
  }).pipe(Effect.provide(setup(transport)));
});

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
    expect(first?.periods).toHaveLength(48);
    expect(prepared[0]?.select(start + 1800).periods[0]?.startAt).toBe(start);
    expect(prepared[0]?.select(start + 3600).periods[0]?.startAt).toBe(start + 3600);
    expect(first?.expiresAt).toBe(start + 6 * 3600);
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

    yield* TestClock.adjust("30 minutes");
    const refreshedAgain = (yield* weather.prepare()).select(start + 3600);
    expect(requests).toHaveLength(4);
    expect(refreshedAgain.checkedAt).toBe(start + 3600);
    expect(refreshedAgain.sourceUpdatedAt).toBe(start - 600);
  }).pipe(Effect.provide(setup(transport)));
});

it.effect("normalizes discovery coordinates to NWS four-decimal precision", () => {
  const canonicalPointUrl = "https://api.weather.gov/points/42.1234,-71.2346";
  const urls: Array<string> = [];

  const transport: Transport = (request, url) =>
    Effect.sync(() => {
      urls.push(url.href);

      return response(request, url.href === canonicalPointUrl ? points() : forecast());
    });

  const layer = Weather.layerWithOptions({
    latitude: 42.123417,
    longitude: -71.234564,
    userAgent: "Beacon weather test (test@example.com)",
  }).pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, HttpClient.make(transport))));

  return Effect.gen(function* () {
    yield* TestClock.setTime(start * 1000);
    const weather = yield* Weather.Service;
    const outcome = (yield* weather.prepare()).select(start);

    expect(outcome.state).toBe("available");
    expect(urls).toEqual([canonicalPointUrl, hourlyUrl]);
  }).pipe(Effect.provide(layer));
});

it.effect("uses exact stale and expiry boundaries and exhausts forecast periods", () => {
  const transport: Transport = (request, url) =>
    Effect.succeed(response(request, url.href === pointUrl ? points() : forecast()));

  return Effect.gen(function* () {
    yield* TestClock.setTime(start * 1000);
    const weather = yield* Weather.Service;
    const prepared = yield* weather.prepare();

    expect(prepared.select(start + 3599).state).toBe("available");
    expect(prepared.select(start + 3600).state).toBe("stale");
    expect(prepared.select(start + 6 * 3600 - 1).state).toBe("stale");
    expect(prepared.select(start + 6 * 3600).state).toBe("unavailable");
  }).pipe(Effect.provide(setup(transport)));
});

for (const [name, transition] of [
  ["spring DST", Date.parse("2030-03-10T07:00:00Z") / 1000],
  ["fall DST", Date.parse("2030-11-03T06:00:00Z") / 1000],
] as const) {
  it.effect(`keeps UTC forecast periods ordered across ${name}`, () => {
    const body = forecast({ at: transition });

    const transport: Transport = (request, url) =>
      Effect.succeed(response(request, url.href === pointUrl ? points() : body));

    return Effect.gen(function* () {
      yield* TestClock.setTime(transition * 1000);
      const weather = yield* Weather.Service;
      const selected = (yield* weather.prepare()).select(transition);
      expect(selected.periods).toHaveLength(48);

      for (const [index, item] of selected.periods.entries()) {
        expect(item.startAt).toBe(transition + index * 3600);
        expect(item.endAt).toBe(item.startAt + 3600);
      }
    }).pipe(Effect.provide(setup(transport)));
  });
}

it.effect("honors provider cache guidance beyond the nominal refresh", () => {
  let forecastCalls = 0;

  const transport: Transport = (request, url) => {
    if (url.href === pointUrl) return Effect.succeed(response(request, points()));
    forecastCalls++;

    return Effect.succeed(response(request, forecast(), { "cache-control": "max-age=3600" }));
  };

  return Effect.gen(function* () {
    yield* TestClock.setTime(start * 1000);
    const weather = yield* Weather.Service;
    yield* weather.prepare();
    yield* TestClock.adjust("30 minutes");
    yield* weather.prepare();
    expect(forecastCalls).toBe(1);
    yield* TestClock.adjust("30 minutes");
    yield* weather.prepare();
    expect(forecastCalls).toBe(2);
  }).pipe(Effect.provide(setup(transport)));
});

it.effect("becomes unavailable exactly when forecast periods are exhausted", () => {
  const shortForecast = forecast();
  shortForecast.properties.periods = shortForecast.properties.periods.slice(0, 2);

  const transport: Transport = (request, url) =>
    Effect.succeed(response(request, url.href === pointUrl ? points() : shortForecast));

  return Effect.gen(function* () {
    yield* TestClock.setTime(start * 1000);
    const weather = yield* Weather.Service;
    const prepared = yield* weather.prepare();
    expect(prepared.select(start).state).toBe("partial");
    expect(prepared.select(start + 3599).periods).toHaveLength(2);
    expect(prepared.select(start + 3600).periods).toHaveLength(1);
    expect(prepared.select(start + 3600).state).toBe("stale");
    expect(prepared.select(start + 2 * 3600).state).toBe("unavailable");
    expect(prepared.select(start + 2 * 3600).periods).toEqual([]);
  }).pipe(Effect.provide(setup(transport)));
});

it.effect("rejects missing, gapped, and malformed forecast temporal data", () => {
  const valid = forecast();
  const second = valid.properties.periods[1];

  if (second === undefined) throw new Error("forecast fixture requires a second period");

  const malformedBodies: ReadonlyArray<unknown> = [
    { properties: { updateTime: valid.properties.updateTime } },
    {
      properties: {
        ...valid.properties,
        periods: [
          valid.properties.periods[0],
          {
            ...second,
            startTime: new Date((start + 2 * 3600) * 1000).toISOString(),
            endTime: new Date((start + 3 * 3600) * 1000).toISOString(),
          },
          ...valid.properties.periods.slice(2),
        ],
      },
    },
    {
      properties: {
        ...valid.properties,
        periods: valid.properties.periods.map((period, index) =>
          index === 0 ? { ...period, startTime: "2030-02-30T12:00:00Z" } : period,
        ),
      },
    },
    { ...valid, properties: { ...valid.properties, updateTime: "not-an-instant" } },
  ];

  return Effect.gen(function* () {
    for (const body of malformedBodies) {
      let forecastCalls = 0;

      const transport: Transport = (request, url) => {
        if (url.href === pointUrl) return Effect.succeed(response(request, points()));
        forecastCalls++;

        return Effect.succeed(response(request, body));
      };

      const outcome = yield* Effect.gen(function* () {
        yield* TestClock.setTime(start * 1000);
        const weather = yield* Weather.Service;

        return (yield* weather.prepare()).select(start);
      }).pipe(Effect.provide(setup(transport)));

      expect(outcome.state).toBe("unavailable");
      expect(outcome.periods).toEqual([]);
      expect(forecastCalls).toBe(1);
    }
  });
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
    expect(retained.periods[0]?.startAt).toBe(start + 3600);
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

it.effect("bounds hung discovery and hung forecast separately at eight seconds", () =>
  Effect.gen(function* () {
    for (const hung of ["discovery", "forecast"] as const) {
      const urls: string[] = [];

      const transport: Transport = (request, url) => {
        urls.push(url.href);

        if (hung === "discovery" || url.href === hourlyUrl) return Effect.never;

        return Effect.succeed(response(request, points()));
      };

      const outcome = yield* Effect.gen(function* () {
        yield* TestClock.setTime(start * 1000);
        const weather = yield* Weather.Service;
        const fiber = yield* Effect.forkChild(weather.prepare());
        yield* TestClock.adjust("8 seconds");

        return (yield* Fiber.join(fiber)).select(start + 8);
      }).pipe(Effect.provide(setup(transport)));

      expect(outcome.state).toBe("unavailable");
      expect(outcome.periods).toEqual([]);
      expect(urls).toEqual(hung === "discovery" ? [pointUrl] : [pointUrl, hourlyUrl]);
    }
  }),
);

it.effect("exhausts transient retries, observes cooldown, and recovers", () => {
  let failing = true;
  let forecastCalls = 0;

  const transport: Transport = (request, url) => {
    if (url.href === pointUrl) return Effect.succeed(response(request, points()));
    forecastCalls++;

    return failing
      ? Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 503 })))
      : Effect.succeed(response(request, forecast()));
  };

  return Effect.gen(function* () {
    yield* TestClock.setTime(start * 1000);
    const weather = yield* Weather.Service;
    const exhausted = yield* Effect.forkChild(weather.prepare());
    yield* TestClock.adjust("2 seconds");
    expect((yield* Fiber.join(exhausted)).select(start + 2).state).toBe("unavailable");
    expect(forecastCalls).toBe(3);

    failing = false;
    expect((yield* weather.prepare()).select(start + 2).state).toBe("unavailable");
    expect(forecastCalls).toBe(3);
    yield* TestClock.adjust("28 seconds");
    const recovered = (yield* weather.prepare()).select(start + 30);
    expect(recovered.state).toBe("available");
    expect(recovered.checkedAt).toBe(start + 30);
    expect(forecastCalls).toBe(4);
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
    const exit = yield* Effect.exit(Weather.Service.pipe(Effect.provide(invalid)));
    expect(exit._tag).toBe("Failure");
    expect(calls).toBe(0);
  });
});

const gridUrl = "https://api.weather.gov/gridpoints/BOX/70,76";

const gridPoints = (forecastGridData = gridUrl) => ({
  properties: { forecastHourly: hourlyUrl, forecastGridData },
});

const celsius = (fahrenheit: number) => ((fahrenheit - 32) * 5) / 9;

const hourIso = (seconds: number) => new Date(seconds * 1000).toISOString();

type GridValues = ReadonlyArray<{ readonly validTime: string; readonly value: number | null }>;

const grid = (values: GridValues, skyCover?: GridValues) => ({
  properties:
    skyCover === undefined
      ? { apparentTemperature: { uom: "wmoUnit:degC", values } }
      : {
          apparentTemperature: { uom: "wmoUnit:degC", values },
          skyCover: { uom: "wmoUnit:percent", values: skyCover },
        },
});

const boston = grid([
  { validTime: `${hourIso(start)}/PT1H`, value: celsius(30) },
  // A seven-hour interval covers hours 1 through 7, as NWS sends for wind chill.
  { validTime: `${hourIso(start + 3600)}/PT7H`, value: celsius(21.6) },
  { validTime: `${hourIso(start + 8 * 3600)}/PT2H`, value: null },
  { validTime: `${hourIso(start + 10 * 3600)}/P1DT2H`, value: celsius(108) },
]);

it.effect("merges NWS gridpoint apparent temperature into hourly periods as feelsLike", () => {
  const urls: Array<string> = [];

  const transport: Transport = (request, url) =>
    Effect.sync(() => {
      urls.push(url.href);

      if (url.href === pointUrl) return response(request, gridPoints());

      return response(request, url.href === gridUrl ? boston : forecast());
    });

  return Effect.gen(function* () {
    yield* TestClock.setTime(start * 1000);
    const weather = yield* Weather.Service;
    const outcome = (yield* weather.prepare()).select(start);

    expect(outcome.state).toBe("available");
    expect(urls.toSorted()).toEqual([gridUrl, hourlyUrl, pointUrl].toSorted());
    expect(outcome.periods.slice(0, 11).map((period) => period.feelsLike)).toEqual([
      30,
      22,
      22,
      22,
      22,
      22,
      22,
      22,
      undefined,
      undefined,
      108,
    ]);
    expect(outcome.periods[35]?.feelsLike).toBe(108);
    expect(outcome.periods[36]).not.toHaveProperty("feelsLike");
  }).pipe(Effect.provide(setup(transport)));
});

it.effect("keeps the hourly forecast when gridpoint data fails, is malformed, or is unsafe", () =>
  Effect.gen(function* () {
    const cases: ReadonlyArray<{
      readonly points: unknown;
      readonly grid: (request: Parameters<Transport>[0]) => HttpClientResponse.HttpClientResponse;
    }> = [
      {
        points: gridPoints(),
        grid: (request) => HttpClientResponse.fromWeb(request, new Response(null, { status: 503 })),
      },
      {
        points: gridPoints(),
        grid: (request) =>
          response(request, grid([{ validTime: `${hourIso(start + 1800)}/PT1H`, value: 1 }])),
      },
      {
        points: gridPoints(),
        grid: (request) =>
          response(request, grid([{ validTime: `${hourIso(start)}/PT30M`, value: 1 }])),
      },
      {
        points: gridPoints(),
        grid: (request) => response(request, { properties: { apparentTemperature: null } }),
      },
      {
        points: gridPoints("https://example.com/gridpoints/BOX/70,76"),
        grid: (request) => response(request, boston),
      },
    ];

    for (const testCase of cases) {
      const urls: Array<string> = [];

      const transport: Transport = (request, url) =>
        Effect.sync(() => {
          urls.push(url.href);

          if (url.href === pointUrl) return response(request, testCase.points);

          return url.href === hourlyUrl ? response(request, forecast()) : testCase.grid(request);
        });

      const outcome = yield* Effect.gen(function* () {
        yield* TestClock.setTime(start * 1000);
        const weather = yield* Weather.Service;

        return (yield* weather.prepare()).select(start);
      }).pipe(Effect.provide(setup(transport)));

      expect(outcome.state).toBe("available");
      expect(outcome.periods).toHaveLength(48);
      expect(outcome.periods.some((period) => "feelsLike" in period)).toBe(false);
      expect(urls).not.toContain("https://example.com/gridpoints/BOX/70,76");
    }
  }),
);

it.effect("abandons a hung gridpoint request inside the acquisition deadline", () => {
  const transport: Transport = (request, url) => {
    if (url.href === gridUrl) return Effect.never;

    return Effect.succeed(response(request, url.href === pointUrl ? gridPoints() : forecast()));
  };

  return Effect.gen(function* () {
    yield* TestClock.setTime(start * 1000);
    const weather = yield* Weather.Service;
    const fiber = yield* Effect.forkChild(weather.prepare());
    yield* TestClock.adjust("7 seconds");
    const outcome = (yield* Fiber.join(fiber)).select(start + 7);

    expect(outcome.state).toBe("available");
    expect(outcome.checkedAt).toBe(start + 7);
    expect(outcome.periods[0]).not.toHaveProperty("feelsLike");
    expect(outcome.periods[0]).not.toHaveProperty("skyCover");
  }).pipe(Effect.provide(setup(transport)));
});

const skyCover = [
  { validTime: `${hourIso(start)}/PT2H`, value: 0 },
  { validTime: `${hourIso(start + 2 * 3600)}/PT1H`, value: null },
  // NWS sky cover is already percent; fractional values round.
  { validTime: `${hourIso(start + 3 * 3600)}/PT1H`, value: 62.6 },
  { validTime: `${hourIso(start + 4 * 3600)}/PT1H`, value: 100 },
];

const gridTransport =
  (body: ReturnType<typeof grid>): Transport =>
  (request, url) =>
    Effect.sync(() => {
      if (url.href === pointUrl) return response(request, gridPoints());

      return response(request, url.href === gridUrl ? body : forecast());
    });

const selectAtStart = Effect.gen(function* () {
  yield* TestClock.setTime(start * 1000);
  const weather = yield* Weather.Service;

  return (yield* weather.prepare()).select(start);
});

it.effect("merges NWS gridpoint sky cover into hourly periods as skyCover", () =>
  Effect.gen(function* () {
    const outcome = yield* selectAtStart;

    expect(outcome.periods.slice(0, 6).map((period) => period.skyCover)).toEqual([
      0,
      0,
      undefined,
      63,
      100,
      undefined,
    ]);
    expect(outcome.periods[0]?.feelsLike).toBe(30);
  }).pipe(
    Effect.provide(
      setup(gridTransport(grid(boston.properties.apparentTemperature.values, skyCover))),
    ),
  ),
);

it.effect("keeps each gridpoint layer independent of the other's failures", () =>
  Effect.gen(function* () {
    const cases = [
      // Malformed apparent temperature keeps sky cover.
      {
        body: grid([{ validTime: `${hourIso(start)}/PT30M`, value: 1 }], skyCover),
        feelsLike: false,
        sky: true,
      },
      // Out-of-range sky cover keeps feels-like.
      {
        body: grid(boston.properties.apparentTemperature.values, [
          { validTime: `${hourIso(start)}/PT1H`, value: 101 },
        ]),
        feelsLike: true,
        sky: false,
      },
      // An unrecognized unit is a schema-level failure in just this layer.
      {
        body: {
          properties: { ...boston.properties, skyCover: { uom: "invalid", values: skyCover } },
        },
        feelsLike: true,
        sky: false,
      },
      // A missing sky cover layer keeps feels-like.
      { body: boston, feelsLike: true, sky: false },
    ] as const;

    for (const testCase of cases) {
      const outcome = yield* selectAtStart.pipe(
        Effect.provide(setup(gridTransport(testCase.body))),
      );

      expect(outcome.state).toBe("available");
      expect(outcome.periods[0]?.feelsLike !== undefined).toBe(testCase.feelsLike);
      expect(outcome.periods[0]?.skyCover !== undefined).toBe(testCase.sky);
    }
  }),
);

it.effect("reports sun-up intervals for the configured point across the selected span", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(start * 1000);
    const weather = yield* Weather.Service;
    const prepared = yield* weather.prepare();
    const outcome = prepared.select(start + 1800);
    const spanStart = outcome.periods[0]?.startAt ?? 0;
    const spanEnd = outcome.periods.at(-1)?.endAt ?? 0;

    expect(spanEnd - spanStart).toBe(48 * 3600);
    expect(outcome.daylight).toEqual(Daylight.intervals(42.1, -71.2, spanStart, spanEnd));
    // 2030-01-15T12:00Z is 7 AM Eastern, before a mid-January sunrise.
    expect(outcome.daylight).toHaveLength(2);
    expect(outcome.daylight?.[0]?.startAt).toBeGreaterThan(spanStart);

    const expired = prepared.select(start + 7 * 3600);
    expect(expired.state).toBe("unavailable");
    expect(expired).not.toHaveProperty("daylight");
  }).pipe(Effect.provide(setup(gridTransport(boston)))),
);
