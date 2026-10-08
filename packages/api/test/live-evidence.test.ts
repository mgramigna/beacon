import type { JsonWire } from "./helpers/json-wire.ts";
import { expect, it } from "@effect/vitest";
import { ConfigProvider, Deferred, Effect, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import { HttpClient, HttpClientResponse } from "effect/unstable/http";
import { NormalizedOutcomes } from "../src/normalized-outcomes.ts";
import { Pipeline } from "../src/pipeline.ts";

const at = Date.parse("2030-01-15T12:00:00Z") / 1000;

const scopes = [
  { route: "Green-B", stop: "70120", direction: 1 },
  { route: "Green-B", stop: "70121", direction: 0 },
  { route: "65", stop: "1272", direction: 1 },
];

const feed = (reference = at, day = "20300115") => ({
  header: { gtfs_realtime_version: "2.0", incrementality: "FULL_DATASET", timestamp: reference },
  entity: scopes.map(({ route, stop, direction }) => ({
    id: stop,
    trip_update: {
      timestamp: reference,
      trip: {
        trip_id: `trip-${stop}`,
        route_id: route,
        direction_id: direction,
        start_date: day,
        start_time: "07:00:00",
      },
      stop_time_update: [
        {
          stop_id: stop,
          stop_sequence: 12,
          arrival: { time: reference + 240 },
          departure: { time: reference + 300 },
        },
      ],
    },
  })),
});

const setup = (
  body: JsonWire = feed(),
  reference = at,
  day = "2030-01-15",
  status = 200,
  blocked?: Deferred.Deferred<void>,
) => {
  let calls = 0;

  const transport = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request, url) => {
      calls++;

      if (url.hostname === "cdn.mbta.com") {
        expect(request.headers["x-api-key"]).toBeUndefined();

        if (blocked !== undefined)
          return Deferred.succeed(blocked, undefined).pipe(Effect.andThen(Effect.never));

        return Effect.succeed(
          HttpClientResponse.fromWeb(request, new Response(JSON.stringify(body), { status })),
        );
      }

      const stop = url.searchParams.get("filter[stop]");
      const prediction = url.pathname === "/predictions";
      const departure = reference + (prediction ? 300 : 360);

      const data =
        prediction || url.searchParams.get("filter[date]") === day
          ? [
              {
                id: "opaque",
                type: prediction ? "prediction" : "schedule",
                attributes: {
                  direction_id: Number(url.searchParams.get("filter[direction_id]")),
                  stop_sequence: 12,
                  arrival_time: new Date((departure - 60) * 1000).toISOString(),
                  departure_time: new Date(departure * 1000).toISOString(),
                },
                relationships: {
                  trip: { data: { type: "trip", id: `trip-${stop}` } },
                  route: { data: { type: "route", id: url.searchParams.get("filter[route]") } },
                  stop: { data: { type: "stop", id: stop } },
                },
              },
            ]
          : [];

      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(JSON.stringify({ data, links: { next: null } })),
        ),
      );
    }),
  );

  return {
    calls: () => calls,
    failFeed: () => {
      status = 503;
    },
    layer: Pipeline.liveOutcomes(transport).pipe(
      Layer.provide(
        ConfigProvider.layer(ConfigProvider.fromUnknown({ MBTA_API_KEY: "synthetic-test-only" })),
      ),
    ),
  };
};

it.effect(
  "production composition resolves ordinary V3 predictions using dated GTFS-RT evidence",
  () => {
    const upstream = setup();

    return Effect.gen(function* () {
      yield* TestClock.setTime(at * 1000);
      const source = yield* NormalizedOutcomes.Service;
      const prepared = yield* source.prepare();
      const result = prepared.select(at);

      for (const value of [result.green_b_inbound, result.green_b_outbound, result["65_inbound"]]) {
        expect(value.departures[0]?.source).toBe("predicted");
        expect(value.departures[0]?.departureAt).toBe(at + 300);
      }

      expect(upstream.calls()).toBe(13);
      yield* source.prepare();
      expect(upstream.calls()).toBe(13);
    }).pipe(Effect.provide(upstream.layer));
  },
);

it.effect("a later failed refresh cannot change an already prepared view", () => {
  const upstream = setup();

  return Effect.gen(function* () {
    yield* TestClock.setTime(at * 1000);
    const source = yield* NormalizedOutcomes.Service;
    const a = yield* source.prepare();
    const original = a.select(at);
    expect(original.green_b_inbound.departures[0]?.source).toBe("predicted");
    upstream.failFeed();
    yield* TestClock.adjust("30 seconds");
    const b = yield* source.prepare();
    expect(b.select(at + 30).green_b_inbound.departures[0]?.source).toBe("scheduled");
    yield* b.commit();
    expect(a.select(at)).toEqual(original);
  }).pipe(Effect.provide(upstream.layer));
});

it.effect("fresh retrieval does not renew observation freshness or advertised validity", () => {
  const body = feed();

  for (const entity of body.entity) entity.trip_update.timestamp = at - 100;
  const upstream = setup(body);

  return Effect.gen(function* () {
    yield* TestClock.setTime(at * 1000);
    const source = yield* NormalizedOutcomes.Service;
    const prepared = yield* source.prepare();
    const first = prepared.select(at).green_b_inbound.departures[0];
    expect(first?.source).toBe("predicted");
    expect(first?.validUntil).toBe(at + 20);
    expect(prepared.select(at + 19).green_b_inbound.departures[0]?.source).toBe("predicted");
    expect(prepared.select(at + 20).green_b_inbound.departures[0]?.source).toBe("scheduled");
  }).pipe(Effect.provide(upstream.layer));
});

it.effect("dates after-midnight predictions by trip start_date, not the civil date", () => {
  const midnight = Date.parse("2030-01-16T05:05:00Z") / 1000;
  const upstream = setup(feed(midnight), midnight);

  return Effect.gen(function* () {
    yield* TestClock.setTime(midnight * 1000);
    const source = yield* NormalizedOutcomes.Service;
    const result = (yield* source.prepare()).select(midnight);
    expect(result.green_b_inbound.departures[0]?.source).toBe("predicted");
  }).pipe(Effect.provide(upstream.layer));
});

it.effect("a hung feed shares the five-second budget without losing scheduled fallback", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(at * 1000);
    const blocked = yield* Deferred.make<void>();
    const upstream = setup(feed(), at, "2030-01-15", 200, blocked);
    yield* Effect.gen(function* () {
      const source = yield* NormalizedOutcomes.Service;
      const pending = yield* source.prepare().pipe(Effect.forkChild);
      yield* Deferred.await(blocked);
      yield* TestClock.adjust("5 seconds");
      const prepared = yield* Fiber.join(pending);
      expect(prepared.select(at + 5).green_b_inbound.departures[0]?.source).toBe("scheduled");
      expect(upstream.calls()).toBe(13);
    }).pipe(Effect.provide(upstream.layer));
  }),
);

it.effect("coalesces feed acquisition across concurrent preparations", () => {
  const upstream = setup();

  return Effect.gen(function* () {
    yield* TestClock.setTime(at * 1000);
    const source = yield* NormalizedOutcomes.Service;

    const results = yield* Effect.all([source.prepare(), source.prepare(), source.prepare()], {
      concurrency: "unbounded",
    });

    for (const prepared of results)
      expect(prepared.select(at).green_b_inbound.departures[0]?.source).toBe("predicted");
    expect(upstream.calls()).toBe(13);
  }).pipe(Effect.provide(upstream.layer));
});

for (const scenario of [
  "missing",
  "stale",
  "conflict",
  "outage",
  "future",
  "old_observation",
  "route",
  "direction",
  "stop",
  "sequence",
  "time",
  "invalid_day",
  "start_time",
  "duplicate",
  "incremental",
  "malformed",
] as const) {
  it.effect(`fails closed with scheduled fallback on ${scenario} evidence`, () => {
    const body = feed(scenario === "stale" ? at - 121 : at);

    if (scenario === "missing") body.entity = [];

    if (scenario === "conflict") body.entity.push(...feed(at, "20300114").entity);

    if (scenario === "duplicate") body.entity.push(...feed().entity);

    if (scenario === "future") body.header.timestamp = at + 1;

    if (scenario === "incremental") body.header.incrementality = "DIFFERENTIAL";

    for (const entity of body.entity) {
      const update = entity.trip_update;

      if (scenario === "old_observation") update.timestamp = at - 121;

      if (scenario === "route") update.trip.route_id = "wrong";

      if (scenario === "direction") update.trip.direction_id = 2;

      if (scenario === "invalid_day") update.trip.start_date = "20300230";

      if (scenario === "start_time") update.trip.start_time = "invalid";

      for (const stop of update.stop_time_update) {
        if (scenario === "stop") stop.stop_id = "wrong";

        if (scenario === "sequence") stop.stop_sequence = 13;

        if (scenario === "time") stop.departure.time++;
      }
    }

    const upstream = setup(
      scenario === "malformed" ? {} : body,
      at,
      "2030-01-15",
      scenario === "outage" ? 503 : 200,
    );

    return Effect.gen(function* () {
      yield* TestClock.setTime(at * 1000);
      const source = yield* NormalizedOutcomes.Service;
      const result = (yield* source.prepare()).select(at);

      for (const value of [result.green_b_inbound, result.green_b_outbound, result["65_inbound"]])
        expect(value.departures[0]?.source).toBe("scheduled");
    }).pipe(Effect.provide(upstream.layer));
  });
}
