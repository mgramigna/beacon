import { expect, it } from "@effect/vitest";
import { ConfigProvider, Effect, Exit, Layer, Schema } from "effect";
import { TestClock } from "effect/testing";
import { HttpClientRequest, HttpServer } from "effect/http";
import { HttpApiMiddleware, HttpApiTest } from "effect/http-api";
import { DeviceAuth } from "../src/auth.ts";
import { SnapshotApi, SnapshotHandlersLive } from "../src/http.ts";
import { Departure, ServiceOutcome, ServiceOutcomes, Snapshot } from "../src/schema.ts";
import { NormalizedOutcomes } from "../src/normalized-outcomes.ts";
import { SnapshotApplication } from "../src/snapshot.ts";
import { Weather } from "../src/weather.ts";
import { NormalizedOutcomesFixture } from "./helpers/normalized-outcomes.ts";
import { makeWebHandler, snapshotLayer } from "./helpers/application.ts";

const key = "0123456789abcdef".repeat(4);

const auth = DeviceAuth.layer.pipe(
  Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ DEVICE_KEY: key }))),
);

const winter = 1894708800; // 2030-01-15T12:00:00Z

const summer = 1910347200; // 2030-07-15T12:00:00Z

const empty: ServiceOutcome = { state: "empty", reasons: [], departures: [] };

const unavailable: ServiceOutcome = {
  state: "unavailable",
  reasons: ["realtime_unavailable", "lookup_failed"],
  departures: [],
};

const departure = (source: Departure["source"], at = winter): Departure => ({
  source,
  departureAt: at + 60,
  validatedAt: at - 100,
  validUntil: at + (source === "scheduled" ? 86300 : 20),
  flags: ["stale", "delayed_uncertain"],
});

const available = (at = winter): ServiceOutcome => ({
  state: "available",
  reasons: [
    "estimated",
    "scheduled",
    "stale",
    "delayed_uncertain",
    "realtime_unavailable",
    "lookup_failed",
    "invalid_records",
  ],
  departures: [departure("predicted", at), departure("estimated", at), departure("scheduled", at)],
});

const mixed: ServiceOutcomes = {
  green_b_inbound: available(),
  green_b_outbound: empty,
  "65_inbound": unavailable,
};

const allUnavailable: ServiceOutcomes = {
  green_b_inbound: unavailable,
  green_b_outbound: unavailable,
  "65_inbound": unavailable,
};

const handlers = SnapshotHandlersLive.pipe(Layer.provide(snapshotLayer), Layer.provide(auth));

const clientWithCredential = (credential: string | undefined) =>
  HttpApiTest.groups(SnapshotApi, ["snapshot"]).pipe(
    Effect.provide([
      handlers,
      auth,
      HttpServer.layerServices,
      HttpApiMiddleware.layerClient(DeviceAuth.Service, ({ request, next }) =>
        next(
          credential === undefined
            ? request
            : HttpClientRequest.setHeader(request, "authorization", credential),
        ),
      ),
    ]),
  );

const client = clientWithCredential(`Bearer ${key}`);

const headers = { authorization: `Bearer ${key}` };

for (const [name, instant, offset] of [
  ["winter", winter, -18000],
  ["summer", summer, -14400],
  ["spring DST transition", 1899356398, -14400], // preparation crosses 2030-03-10T07:00:00Z
  ["fall DST transition", 1919915998, -18000], // preparation crosses 2030-11-03T06:00:00Z
] as const) {
  it.effect(`reads ${name} Boston time after preparation, with integer seconds`, () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(instant * 1000 + 987);
      const api = yield* client;
      const [body, response] = yield* api.snapshot.get({ responseMode: "decoded-and-response" });
      expect(response.status).toBe(200);
      expect(response.headers["content-type"]).toContain("application/json");
      expect(body.clock).toEqual({ referenceAt: instant + 5, utcOffsetSeconds: offset });
      expect(body.version).toBe(1);
      expect(body.services).toEqual(allUnavailable);
    }).pipe(Effect.provide(NormalizedOutcomesFixture.testLayer(allUnavailable, 5000))),
  );
}

// Synthetic seam scenarios, not an implementation or proof of MBTA transit policy.
for (const boundary of ["departure", "eligibility"] as const) {
  it.effect(`selects at the final instant after crossing ${boundary} during preparation`, () => {
    const candidate: Departure = {
      source: "predicted",
      departureAt: winter + (boundary === "departure" ? 2 : 60),
      validatedAt: winter - (boundary === "eligibility" ? 118 : 0),
      validUntil: winter + (boundary === "eligibility" ? 2 : 120),
      flags: [],
    };

    const selectedAt: number[] = [];

    return Effect.gen(function* () {
      yield* TestClock.setTime((winter - 5) * 1000);
      const api = yield* client;
      const before = yield* api.snapshot.get();
      expect(before.clock.referenceAt).toBe(winter);
      expect(before.services.green_b_inbound.departures).toEqual([candidate]);
      const body = yield* api.snapshot.get();
      expect(body.clock.referenceAt).toBe(winter + 5);
      expect(selectedAt).toEqual([before.clock.referenceAt, body.clock.referenceAt]);
      expect(body.services).toEqual({ ...allUnavailable, green_b_inbound: empty });
      expect(yield* (yield* NormalizedOutcomesFixture.TestService).calls()).toBe(2);
    }).pipe(
      Effect.provide(
        NormalizedOutcomesFixture.testLayerWithSelect((referenceAt) => {
          selectedAt.push(referenceAt);

          const eligible =
            boundary === "departure"
              ? candidate.departureAt >= referenceAt
              : candidate.validUntil > referenceAt;

          return {
            ...allUnavailable,
            green_b_inbound: eligible
              ? { state: "available", reasons: [], departures: [candidate] }
              : empty,
          };
        }, 5000),
      ),
    );
  });
}

it.effect("preserves normalized mixed outcomes, provenance, flags and original deadlines", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(winter * 1000);
    const api = yield* client;
    const body = yield* api.snapshot.get();
    expect(body.services).toEqual(mixed);
    expect(body.services.green_b_inbound.departures.map((d) => d.validUntil)).toEqual([
      winter + 20,
      winter + 20,
      winter + 86300,
    ]);
    expect(yield* (yield* NormalizedOutcomesFixture.TestService).calls()).toBe(1);
  }).pipe(Effect.provide(NormalizedOutcomesFixture.testLayer(mixed))),
);

for (const credential of [
  undefined,
  "",
  "Basic abc",
  "Bearer",
  "Bearer ",
  "Bearer short",
  `Bearer ${"f".repeat(64)}`,
  `Bearer ${key} extra`,
  `Bearer ${"g".repeat(64)}`,
]) {
  it.effect(
    `rejects malformed/wrong authentication (${String(credential).slice(0, 18)}) without data access`,
    () =>
      Effect.gen(function* () {
        const fixture = yield* NormalizedOutcomesFixture.TestService;
        expect(yield* fixture.calls()).toBe(0);
        const api = yield* clientWithCredential(credential);
        const response = yield* api.snapshot.get({ responseMode: "response-only" });
        expect(response.status).toBe(401);
        const text = yield* response.text;
        expect(text).not.toContain(key);
        expect(text).not.toContain("departures");
        expect(yield* fixture.calls()).toBe(0);
      }).pipe(Effect.provide(NormalizedOutcomesFixture.testLayer(mixed))),
  );
}

for (const value of [
  undefined,
  "",
  "secret-marker",
  "a".repeat(63),
  "a".repeat(65),
  "z".repeat(64),
  123,
  null,
]) {
  it.effect(`fails closed for configuration ${String(value).slice(0, 18)}`, () =>
    Effect.gen(function* () {
      const result = yield* Effect.exit(
        Layer.build(DeviceAuth.layer).pipe(
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromUnknown(value === undefined ? {} : { DEVICE_KEY: value }),
            ),
          ),
        ),
      );

      expect(Exit.isFailure(result)).toBe(true);
      expect(JSON.stringify(result)).not.toContain("secret-marker");
    }).pipe(Effect.provide(NormalizedOutcomesFixture.testLayer(mixed))),
  );
}

it.effect("maximum populated serialized snapshot is compact and has only wire fields", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(winter * 1000);
    const api = yield* client;
    const response = yield* api.snapshot.get({ responseMode: "response-only" });
    expect(response.status).toBe(200);
    const text = yield* response.text;
    expect(new TextEncoder().encode(text).byteLength).toBeLessThanOrEqual(8192);
    const body = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Snapshot))(text);
    expect(Object.keys(body).sort()).toEqual(["clock", "services", "version", "weather"]);
    expect(Object.keys(body.clock).sort()).toEqual(["referenceAt", "utcOffsetSeconds"]);
    expect(Object.keys(body.services).sort()).toEqual([
      "65_inbound",
      "green_b_inbound",
      "green_b_outbound",
    ]);

    for (const outcome of Object.values(body.services)) {
      expect(Object.keys(outcome).sort()).toEqual(["departures", "reasons", "state"]);
      expect(outcome.departures).toHaveLength(3);

      for (const d of outcome.departures)
        expect(Object.keys(d).sort()).toEqual([
          "departureAt",
          "flags",
          "source",
          "validUntil",
          "validatedAt",
        ]);
    }

    for (const forbidden of [
      key,
      "headsign",
      "destination",
      "countdown",
      "trip_id",
      "stop_id",
      "display",
      "label",
      "error",
      "token",
    ])
      expect(text).not.toContain(forbidden);
  }).pipe(
    Effect.provide(
      NormalizedOutcomesFixture.testLayer({
        green_b_inbound: available(),
        green_b_outbound: available(),
        "65_inbound": available(),
      }),
    ),
  ),
);

it.effect("maximum permitted combined payload passes the application encoder within budget", () =>
  Effect.gen(function* () {
    const minimum = -8_640_000_000_000;

    const maximalDeparture = {
      departureAt: minimum,
      source: "estimated" as const,
      validatedAt: minimum,
      validUntil: minimum,
      flags: ["delayed_uncertain", "stale"] as const,
    };

    const maximalOutcome = {
      state: "available" as const,
      reasons: [
        "estimated",
        "scheduled",
        "stale",
        "delayed_uncertain",
        "realtime_unavailable",
        "lookup_failed",
        "invalid_records",
      ] as const,
      departures: Array.from({ length: 3 }, () => maximalDeparture),
    };

    const maximalServices = {
      green_b_inbound: maximalOutcome,
      green_b_outbound: maximalOutcome,
      "65_inbound": maximalOutcome,
    };

    const maximum = 8_640_000_000_000;
    const weatherStart = maximum - 48 * 3600;

    const maximalWeather = {
      state: "available" as const,
      provider: "nws" as const,
      units: { temperature: "fahrenheit" as const, precipitation: "percent" as const },
      checkedAt: minimum,
      sourceUpdatedAt: minimum,
      expiresAt: maximum,
      periods: Array.from({ length: 48 }, (_, index) => ({
        startAt: weatherStart + index * 3600,
        endAt: weatherStart + (index + 1) * 3600,
        temperature: -200,
        precipitation: null,
        feelsLike: -200,
        symbol: "snow" as const,
      })),
      // Four intervals is the contract maximum; minute-aligned like production.
      daylight: Array.from({ length: 4 }, (_, index) => ({
        startAt: weatherStart + index * 12 * 3600 + 60,
        endAt: weatherStart + index * 12 * 3600 + 6 * 3600 - 60,
      })),
    };

    const maximalWeatherLayer = Layer.succeed(Weather.Service, {
      prepare: () => Effect.succeed({ select: () => maximalWeather }),
    });

    const maximalHandlers = SnapshotHandlersLive.pipe(
      Layer.provide(SnapshotApplication.layer),
      Layer.provide(NormalizedOutcomesFixture.testLayer(maximalServices)),
      Layer.provide(maximalWeatherLayer),
      Layer.provide(auth),
    );

    const maximalClient = HttpApiTest.groups(SnapshotApi, ["snapshot"]).pipe(
      Effect.provide([
        maximalHandlers,
        auth,
        HttpServer.layerServices,
        HttpApiMiddleware.layerClient(DeviceAuth.Service, ({ request, next }) =>
          next(HttpClientRequest.setHeader(request, "authorization", `Bearer ${key}`)),
        ),
      ]),
    );

    yield* TestClock.setTime(winter * 1000);
    const api = yield* maximalClient;
    const response = yield* api.snapshot.get({ responseMode: "response-only" });
    const encoded = yield* response.text;
    expect(response.status).toBe(200);
    expect(new TextEncoder().encode(encoded).byteLength).toBeLessThanOrEqual(8192);
    expect(
      (yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Snapshot))(encoded)).weather,
    ).toEqual(maximalWeather);
  }),
);

// Mutate unknown values, never cast malformed data into a trusted service interface.
const validSnapshot = {
  version: 1,
  clock: { referenceAt: winter, utcOffsetSeconds: -18000 },
  services: mixed,
  weather: {
    state: "unavailable",
    provider: "nws",
    units: { temperature: "fahrenheit", precipitation: "percent" },
    checkedAt: winter,
    expiresAt: winter,
    periods: [],
  },
};

const invalidSnapshots: ReadonlyArray<readonly [string, unknown]> = [
  ["version missing", { clock: validSnapshot.clock, services: mixed }],
  ["unsupported version", { ...validSnapshot, version: 2 }],
  ["missing clock", { version: 1, services: mixed }],
  [
    "fractional reference",
    { ...validSnapshot, clock: { referenceAt: winter + 0.1, utcOffsetSeconds: -18000 } },
  ],
  [
    "string reference",
    { ...validSnapshot, clock: { referenceAt: String(winter), utcOffsetSeconds: -18000 } },
  ],
  ["offset bound", { ...validSnapshot, clock: { referenceAt: winter, utcOffsetSeconds: 86401 } }],
  [
    "fractional offset",
    { ...validSnapshot, clock: { referenceAt: winter, utcOffsetSeconds: 0.5 } },
  ],
  [
    "fixed key missing",
    { ...validSnapshot, services: { green_b_inbound: empty, green_b_outbound: empty } },
  ],
];

for (const [name, value] of invalidSnapshots)
  it.effect(`schema rejects ${name}`, () =>
    Effect.gen(function* () {
      expect(Exit.isFailure(yield* Effect.exit(Schema.decodeUnknownEffect(Snapshot)(value)))).toBe(
        true,
      );
    }),
  );

const invalidDepartures: unknown[] = [
  ...["departureAt", "validatedAt", "validUntil", "source", "flags"].map((field) =>
    Object.fromEntries(Object.entries(departure("predicted")).filter(([key]) => key !== field)),
  ),
  ...["departureAt", "validatedAt", "validUntil"].flatMap((field) =>
    [1.5, "123", null, Infinity, 8640000000001].map((value) => ({
      ...departure("predicted"),
      [field]: value,
    })),
  ),
  { ...departure("predicted"), source: "realtime" },
  { ...departure("predicted"), flags: ["unknown"] },
  { ...departure("predicted"), flags: ["stale", "stale"] },
  { ...departure("predicted"), flags: ["stale", "delayed_uncertain", "stale"] },
];

it.effect("departure schema rejects missing fields, invalid timestamps and vocabulary", () =>
  Effect.gen(function* () {
    for (const value of invalidDepartures)
      expect(Exit.isFailure(yield* Effect.exit(Schema.decodeUnknownEffect(Departure)(value)))).toBe(
        true,
      );
  }),
);

it.effect("outcome schema enforces states, reason vocabulary and array bounds", () =>
  Effect.gen(function* () {
    for (const value of [
      { state: "unknown", reasons: [], departures: [] },
      { state: "empty", departures: [] },
      { state: "empty", reasons: [] },
      { ...empty, reasons: ["unknown"] },
      { ...empty, reasons: ["stale", "stale"] },
      { ...empty, state: "available" },
      { ...available(), state: "unavailable" },
      { ...available(), state: "empty" },
      { ...available(), departures: Array.from({ length: 4 }, () => departure("predicted")) },
    ])
      expect(
        Exit.isFailure(yield* Effect.exit(Schema.decodeUnknownEffect(ServiceOutcome)(value))),
      ).toBe(true);
  }),
);

it.effect("invalid adapter output fails the whole request without leaking unknown fields", () => {
  // Extra fields are structurally assignable, but are forbidden by the runtime boundary.
  const malformed = {
    ...mixed,
    green_b_inbound: { ...available(), headsign: "private-upstream-marker", token: key },
  };

  return Effect.gen(function* () {
    const api = yield* client;
    const response = yield* api.snapshot.get({ responseMode: "response-only" });
    expect(response.status).toBe(500);
    const text = yield* response.text;
    expect(text).not.toContain("private-upstream-marker");
    expect(text).not.toContain(key);
    expect(text).not.toContain("departures");
  }).pipe(Effect.provide(NormalizedOutcomesFixture.testLayer(malformed)));
});

it.effect("overfull normalized outcomes cannot become successful snapshots", () =>
  Effect.gen(function* () {
    const api = yield* client;
    const response = yield* api.snapshot.get({ responseMode: "response-only" });
    const text = yield* response.text;
    expect(response.status).toBe(500);
    expect(text).not.toContain("departures");
    expect(text).not.toContain(key);
  }).pipe(
    Effect.provide(
      NormalizedOutcomesFixture.testLayer({
        ...mixed,
        green_b_inbound: {
          ...available(),
          departures: Array.from({ length: 4 }, () => departure("predicted")),
        },
      }),
    ),
  ),
);

// The installed rc.112 HttpApiTest does not run pre-response handlers; verify no-store in the Web adapter.
it("Web adapter smoke consumes its response before disposal", async () => {
  const outcomes = Layer.succeed(NormalizedOutcomes.Service, {
    prepare: () => Effect.succeed({ select: () => allUnavailable, commit: () => Effect.void }),
  });

  const web = makeWebHandler(outcomes, auth);

  try {
    const response = await web.handler(new Request("http://localhost/v1/snapshot", { headers }));
    const text = await response.text();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(Schema.decodeUnknownSync(Schema.fromJsonString(Snapshot))(text).services).toEqual(
      allUnavailable,
    );
  } finally {
    await web.dispose();
  }
});
