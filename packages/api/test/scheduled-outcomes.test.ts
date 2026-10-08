import type { JsonObject, JsonWire } from "./helpers/json-wire.ts";
import { expect, it } from "@effect/vitest";
import { ConfigProvider, Deferred, Effect, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import {
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
  HttpServer,
} from "effect/unstable/http";
import { HttpApiMiddleware, HttpApiTest } from "effect/unstable/httpapi";
import { DeviceAuth } from "../src/auth.ts";
import { IdentityEvidence } from "../src/identity-evidence.ts";
import { SnapshotApi, SnapshotHandlersLive } from "../src/http.ts";
import { MbtaSource } from "../src/mbta-source.ts";
import { NormalizedOutcomes } from "../src/normalized-outcomes.ts";
import { ScheduledOutcomes } from "../src/scheduled-outcomes.ts";
import { SnapshotApplication } from "../src/snapshot.ts";
import { makeWebHandler } from "../src/web.ts";

const key = "0123456789abcdef".repeat(4);

const referenceAt = Date.parse("2030-01-15T12:00:00Z") / 1000;

const config = ConfigProvider.layer(
  ConfigProvider.fromUnknown({ DEVICE_KEY: key, MBTA_API_KEY: "synthetic-mbta-key" }),
);

const auth = DeviceAuth.layer.pipe(Layer.provide(config));

type Transport = Parameters<typeof HttpClient.make>[0];

const outcomes = (transport: Transport) =>
  ScheduledOutcomes.layer.pipe(
    Layer.provide(MbtaSource.layer),
    Layer.provide(Layer.succeed(HttpClient.HttpClient, HttpClient.make(transport))),
    Layer.provide(IdentityEvidence.v3Gate),
    Layer.provide(config),
  );

const client = (credential = key) =>
  HttpApiTest.groups(SnapshotApi, ["snapshot"]).pipe(
    Effect.provide([
      SnapshotHandlersLive.pipe(Layer.provide(SnapshotApplication.layer), Layer.provide(auth)),
      auth,
      HttpServer.layerServices,
      HttpApiMiddleware.layerClient(DeviceAuth.Service, ({ request, next }) =>
        next(HttpClientRequest.setHeader(request, "authorization", `Bearer ${credential}`)),
      ),
    ]),
  );

const page = (data: JsonWire[] = [], next: string | null = null) => ({ data, links: { next } });

const reply = (request: Parameters<Transport>[0], body: JsonWire = page(), status = 200) =>
  Effect.succeed(
    HttpClientResponse.fromWeb(request, new Response(JSON.stringify(body), { status })),
  );

// Synthetic public V3 serializer inputs: predictions deliberately have NO service-day proof.
function record(url: URL, trip: string, at: number, attributes: JsonObject = {}) {
  return {
    id: `opaque-${trip}`,
    type: url.pathname === "/predictions" ? "prediction" : "schedule",
    attributes: {
      direction_id: Number(url.searchParams.get("filter[direction_id]")),
      stop_sequence: 12,
      arrival_time: new Date((at - 60) * 1000).toISOString(),
      departure_time: new Date(at * 1000).toISOString(),
      ...attributes,
    },
    relationships: {
      route: { data: { type: "route", id: url.searchParams.get("filter[route]") } },
      stop: { data: { type: "stop", id: url.searchParams.get("filter[stop]") } },
      trip: { data: { type: "trip", id: trip } },
    },
  };
}

const isToday = (url: URL) => url.searchParams.get("filter[date]") === "2030-01-15";

it.effect("authenticates before real-adapter work and preserves v1/body budget", () => {
  const requests: URL[] = [];

  return Effect.gen(function* () {
    yield* TestClock.setTime(referenceAt * 1000);
    const unauthorized = yield* client("f".repeat(64));
    const denied = yield* unauthorized.snapshot.get({ responseMode: "response-only" });
    expect(denied.status).toBe(401);
    expect(requests).toHaveLength(0);
    const api = yield* client();
    const [body, response] = yield* api.snapshot.get({ responseMode: "decoded-and-response" });
    expect(response.status).toBe(200);
    expect(body.version).toBe(1);
    expect(body.clock).toEqual({ referenceAt, utcOffsetSeconds: -18000 });
    expect(new TextEncoder().encode(JSON.stringify(body)).byteLength).toBeLessThanOrEqual(8192);

    for (const service of Object.values(body.services)) {
      expect(service.state).toBe("available");
      expect(service.reasons).toEqual(["scheduled", "realtime_unavailable"]);
      expect(service.departures).toEqual([
        {
          source: "scheduled",
          departureAt: referenceAt + 60,
          validatedAt: referenceAt,
          validUntil: referenceAt + 86400,
          flags: [],
        },
      ]);
    }

    expect(requests).toHaveLength(12);
    expect(requests.slice(0, 3).map((url) => url.pathname)).toEqual(Array(3).fill("/predictions"));

    for (const stop of ["70120", "70121", "1272"]) {
      expect(
        requests.flatMap((url) =>
          url.pathname === "/schedules" && url.searchParams.get("filter[stop]") === stop
            ? [url.searchParams.get("filter[date]")]
            : [],
        ),
      ).toEqual(["2030-01-14", "2030-01-15", "2030-01-16"]);
    }

    expect(
      requests.every((url) => ![...url.searchParams.keys()].some((key) => key.includes("time"))),
    ).toBe(true);
  }).pipe(
    Effect.provide(
      outcomes((request, url) => {
        requests.push(url);

        return reply(request, page(isToday(url) ? [record(url, "trip", referenceAt + 60)] : []));
      }),
    ),
  );
});

it.effect(
  "selects inclusive horizon, no arrivals/padding/no-pickup; preserves distinct simultaneous events",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(referenceAt * 1000);
      const api = yield* client();
      const body = yield* api.snapshot.get();
      expect(body.services.green_b_inbound.departures.map((d) => d.departureAt)).toEqual([
        referenceAt,
        referenceAt + 5400,
        referenceAt + 5400,
      ]);
    }).pipe(
      Effect.provide(
        outcomes((request, url) =>
          reply(
            request,
            page(
              isToday(url)
                ? [
                    record(url, "past", referenceAt - 1),
                    record(url, "now", referenceAt),
                    record(url, "z", referenceAt + 5400),
                    record(url, "a", referenceAt + 5400),
                    record(url, "beyond", referenceAt + 5401),
                    record(url, "no-pickup", referenceAt + 1, { pickup_type: 1 }),
                    record(url, "arrival-only", referenceAt + 2, { departure_time: null }),
                  ]
                : [],
            ),
          ),
        ),
      ),
    ),
);

for (const prediction of ["positive", "cancelled", "added", "no-data"] as const) {
  it.effect(`omits unresolved ${prediction} prediction without guessing or broad suppression`, () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(referenceAt * 1000);
      const api = yield* client();
      const body = yield* api.snapshot.get();

      for (const service of Object.values(body.services)) {
        expect(service.state).toBe("available");
        expect(service.departures.map((d) => d.source)).toEqual(["scheduled"]);
        expect(service.reasons).toContain("invalid_records");
        expect(service.reasons).toContain("realtime_unavailable");
      }
    }).pipe(
      Effect.provide(
        outcomes((request, url) =>
          reply(
            request,
            page(
              url.pathname === "/predictions"
                ? [
                    record(
                      url,
                      "same-trip",
                      referenceAt + 30,
                      prediction === "cancelled"
                        ? { schedule_relationship: "CANCELLED", departure_time: null }
                        : prediction === "added"
                          ? { schedule_relationship: "ADDED" }
                          : prediction === "no-data"
                            ? { schedule_relationship: "NO_DATA" }
                            : {},
                    ),
                  ]
                : isToday(url)
                  ? [record(url, "same-trip", referenceAt + 60)]
                  : [],
            ),
          ),
        ),
      ),
    ),
  );
}

it.effect(
  "keeps reliable empty, missing coverage unavailable and available siblings independent",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(referenceAt * 1000);
      const api = yield* client();
      const body = yield* api.snapshot.get();
      expect(body.services.green_b_inbound).toEqual({
        state: "empty",
        departures: [],
        reasons: [],
      });
      expect(body.services.green_b_outbound.state).toBe("unavailable");
      expect(body.services.green_b_outbound.reasons).toContain("lookup_failed");
      expect(body.services["65_inbound"].state).toBe("available");
      expect(body.services["65_inbound"].reasons).toContain("lookup_failed");
    }).pipe(
      Effect.provide(
        outcomes((request, url) => {
          const stop = url.searchParams.get("filter[stop]");

          if (isToday(url) && stop !== "70120") return reply(request, {}, 503);

          return reply(
            request,
            page(
              stop === "1272" && url.searchParams.get("filter[date]") === "2030-01-14"
                ? [record(url, "overnight", referenceAt + 60)]
                : [],
            ),
          );
        }),
      ),
    ),
);

for (const kind of ["malformed", "scope", "identity", "unknown", "prediction"] as const) {
  it.effect(`does not turn zero surviving ${kind} records into reliable empty`, () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(referenceAt * 1000);
      const api = yield* client();
      const body = yield* api.snapshot.get();
      expect(body.services.green_b_inbound.state).toBe("unavailable");
      expect(body.services.green_b_inbound.reasons).toContain("invalid_records");
    }).pipe(
      Effect.provide(
        outcomes((request, url) => {
          if (kind === "prediction")
            return reply(
              request,
              page(url.pathname === "/predictions" ? [record(url, "undated", referenceAt)] : []),
            );

          const bad = record(
            url,
            "bad",
            referenceAt,
            kind === "scope"
              ? { direction_id: 42 }
              : kind === "identity"
                ? { stop_sequence: null }
                : kind === "unknown"
                  ? { pickup_type: 99 }
                  : {},
          );

          return reply(request, page(isToday(url) ? [kind === "malformed" ? {} : bad] : []));
        }),
      ),
    ),
  );
}

it.effect("preserves valid siblings of malformed records without claiming reliable empty", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(referenceAt * 1000);
    const api = yield* client();
    const body = yield* api.snapshot.get();
    expect(body.services.green_b_inbound.state).toBe("available");
    expect(body.services.green_b_inbound.reasons).toContain("invalid_records");
    expect(body.services.green_b_inbound.departures).toHaveLength(1);
  }).pipe(
    Effect.provide(
      outcomes((request, url) =>
        reply(request, page(isToday(url) ? [{}, record(url, "good", referenceAt + 60)] : [])),
      ),
    ),
  ),
);

for (const failure of ["later-page", "page-limit", "record-limit", "byte-limit"] as const) {
  it.effect(`${failure} cannot publish partial positive generations`, () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(referenceAt * 1000);
      const api = yield* client();
      const body = yield* api.snapshot.get();
      expect(body.services.green_b_inbound.state).toBe("unavailable");
      expect(body.services.green_b_inbound.departures).toEqual([]);
      expect(body.services.green_b_inbound.reasons).toContain("lookup_failed");
    }).pipe(
      Effect.provide(
        outcomes((request, url) => {
          if (!isToday(url)) return reply(request);
          const fact = record(url, "partial", referenceAt + 60);

          if (failure === "record-limit") return reply(request, page(Array(501).fill(fact)));

          if (failure === "byte-limit")
            return reply(request, { data: [fact], padding: "x".repeat(1024 * 1024) });
          const offset = Number(url.searchParams.get("page[offset]"));

          if (offset > 0 && failure === "later-page") return reply(request, {}, 503);
          const next = new URL(url);
          next.searchParams.set("page[offset]", String(offset + 500));

          return reply(request, page([fact], next.href));
        }),
      ),
    ),
  );
}

it.effect("caps a two-page cold traversal at 24 requests without retries", () => {
  let count = 0;

  return Effect.gen(function* () {
    yield* TestClock.setTime(referenceAt * 1000);
    const api = yield* client();
    const body = yield* api.snapshot.get();
    expect(count).toBe(24);
    expect(body.services.green_b_inbound.state).toBe("empty");
  }).pipe(
    Effect.provide(
      outcomes((request, url) => {
        count++;
        const next = new URL(url);
        next.searchParams.set("page[offset]", "500");

        return reply(
          request,
          page([], url.searchParams.get("page[offset]") === "0" ? next.href : null),
        );
      }),
    ),
  );
});

it.effect(
  "bounds concurrent HTTP to three and cancels unfinished work at the shared five-second budget",
  () =>
    Effect.gen(function* () {
      const blocked = yield* Deferred.make<void>();
      let active = 0;
      let maximum = 0;
      let count = 0;

      const transport: Transport = (request, url) =>
        Effect.gen(function* () {
          count++;
          active++;
          maximum = Math.max(maximum, active);

          // Complete yesterday's and today's timetables; leave tomorrow blocked.
          if (url.searchParams.get("filter[date]") === "2030-01-16") {
            if (active === 3) yield* Deferred.succeed(blocked, undefined);

            return yield* Effect.never;
          }

          return yield* reply(
            request,
            page(isToday(url) ? [record(url, "complete", referenceAt + 60)] : []),
          );
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              active--;
            }),
          ),
        );

      yield* TestClock.setTime(referenceAt * 1000);
      const api = yield* client().pipe(Effect.provide(outcomes(transport)));
      const fiber = yield* api.snapshot.get().pipe(Effect.forkChild);
      yield* Deferred.await(blocked);
      expect(maximum).toBe(3);
      yield* TestClock.adjust(4999);
      expect(active).toBe(3);
      yield* TestClock.adjust(1);
      const body = yield* Fiber.join(fiber);
      expect(body.clock.referenceAt).toBe(referenceAt + 5);
      expect(active).toBe(0);
      expect(count).toBe(12);

      for (const service of Object.values(body.services)) {
        expect(service.state).toBe("available");
        expect(service.reasons).toContain("lookup_failed");
      }

      yield* TestClock.adjust(10000);
      expect(count).toBe(12);
    }),
);

it.effect("prediction phase cannot grant timetables a fresh budget", () =>
  Effect.gen(function* () {
    const ready = yield* Deferred.make<void>();
    let count = 0;
    yield* TestClock.setTime(referenceAt * 1000);

    const api = yield* client().pipe(
      Effect.provide(
        outcomes(() =>
          Effect.gen(function* () {
            count++;

            if (count === 3) yield* Deferred.succeed(ready, undefined);

            return yield* Effect.never;
          }),
        ),
      ),
    );

    const fiber = yield* api.snapshot.get().pipe(Effect.forkChild);
    yield* Deferred.await(ready);
    yield* TestClock.adjust(5000);
    const body = yield* Fiber.join(fiber);
    expect(count).toBe(3);

    for (const service of Object.values(body.services)) expect(service.state).toBe("unavailable");
  }),
);

it.effect(
  "crosses Boston midnight using final supported dates without fetching new coverage",
  () => {
    const before = Date.parse("2030-01-16T04:59:59Z") / 1000;
    const requests: URL[] = [];

    return Effect.gen(function* () {
      yield* TestClock.setTime(before * 1000);
      const api = yield* client();
      const body = yield* api.snapshot.get();
      expect(body.clock.referenceAt).toBe(before + 2);
      expect(body.services.green_b_inbound.state).toBe("unavailable");
      expect(body.services.green_b_outbound.departures.map((d) => d.departureAt)).toEqual([
        before + 60,
      ]);
      expect(body.services.green_b_outbound.reasons).toContain("lookup_failed");
      expect(requests).toHaveLength(12);
      expect(requests.some((url) => url.searchParams.get("filter[date]") === "2030-01-17")).toBe(
        false,
      );
    }).pipe(
      Effect.provide(
        outcomes((request, url) =>
          Effect.gen(function* () {
            requests.push(url);
            const day = url.searchParams.get("filter[date]");

            if (day === "2030-01-16" && url.searchParams.get("filter[stop]") === "1272")
              yield* TestClock.setTime((before + 2) * 1000);

            return yield* reply(
              request,
              page(
                day === "2030-01-14" ||
                  (day === "2030-01-15" && url.searchParams.get("filter[stop]") === "70121")
                  ? [record(url, "overnight", before + 60)]
                  : [],
              ),
            );
          }),
        ),
      ),
    );
  },
);

it.effect("uses conservative traversal-start validation and original strict 24-hour deadline", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(referenceAt * 1000 + 900);
    const prepared = yield* (yield* NormalizedOutcomes.Service).prepare();
    const early = prepared.select(referenceAt + 86399).green_b_inbound;
    expect(early.departures[0]?.validatedAt).toBe(referenceAt);
    expect(early.departures[0]?.validUntil).toBe(referenceAt + 86400);
    expect(prepared.select(referenceAt + 86400).green_b_inbound.state).toBe("unavailable");
    expect(prepared.select(referenceAt + 86399)).toEqual(prepared.select(referenceAt + 86399));
  }).pipe(
    Effect.provide(
      outcomes((request, url) =>
        reply(request, page(isToday(url) ? [record(url, "future", referenceAt + 86400)] : [])),
      ),
    ),
  ),
);

for (const kind of ["malformed", "unresolved", "schedule"] as const) {
  it.effect(`retains ${kind} negative evidence when page two exhausts the shared budget`, () =>
    Effect.gen(function* () {
      const blocked = yield* Deferred.make<void>();
      let aborted = false;
      yield* TestClock.setTime(referenceAt * 1000);

      const api = yield* client().pipe(
        Effect.provide(
          outcomes((request, url) =>
            Effect.gen(function* () {
              expect(request.headers["x-api-key"]).toBe("synthetic-mbta-key");

              const target =
                url.searchParams.get("filter[stop]") === "70120" &&
                (kind === "schedule" ? isToday(url) : url.pathname === "/predictions");

              if (!target) return yield* reply(request);

              if (url.searchParams.get("page[offset]") === "500") {
                yield* Deferred.succeed(blocked, undefined);

                return yield* Effect.never.pipe(
                  Effect.ensuring(
                    Effect.sync(() => {
                      aborted = true;
                    }),
                  ),
                );
              }

              const next = new URL(url);
              next.searchParams.set("page[offset]", "500");

              return yield* reply(
                request,
                page(
                  [
                    kind === "malformed"
                      ? {}
                      : record(url, "unresolved", referenceAt + 60, { stop_sequence: null }),
                    record(url, "partial-positive", referenceAt + 90),
                  ],
                  next.href,
                ),
              );
            }),
          ),
        ),
      );

      const fiber = yield* api.snapshot.get().pipe(Effect.forkChild);
      yield* Deferred.await(blocked);
      yield* TestClock.adjust(5000);
      const body = yield* Fiber.join(fiber);
      expect(body.clock.referenceAt).toBe(referenceAt + 5);
      expect(aborted).toBe(true);
      expect(body.services.green_b_inbound.state).toBe("unavailable");
      expect(body.services.green_b_inbound.departures).toEqual([]);
      expect(body.services.green_b_inbound.reasons).toContain("invalid_records");
      expect(body.services.green_b_inbound.reasons).toContain("lookup_failed");
      expect(body.services.green_b_outbound.state).toBe("empty");
    }),
  );
}

it.effect("one hung prediction does not block independent timetable acquisition", () =>
  Effect.gen(function* () {
    const completed = yield* Deferred.make<void>();
    let schedules = 0;
    yield* TestClock.setTime(referenceAt * 1000);

    const api = yield* client().pipe(
      Effect.provide(
        outcomes((request, url) =>
          Effect.gen(function* () {
            if (url.pathname === "/predictions" && url.searchParams.get("filter[stop]") === "70120")
              return yield* Effect.never;

            if (url.pathname === "/schedules") {
              schedules++;

              if (schedules === 9) yield* Deferred.succeed(completed, undefined);
            }

            return yield* reply(
              request,
              page(isToday(url) ? [record(url, "good", referenceAt + 60)] : []),
            );
          }),
        ),
      ),
    );

    const fiber = yield* api.snapshot.get().pipe(Effect.forkChild);
    yield* Deferred.await(completed);
    yield* TestClock.adjust(5000);
    const body = yield* Fiber.join(fiber);
    expect(body.services.green_b_inbound.state).toBe("available");
    expect(body.services.green_b_inbound.reasons).toContain("lookup_failed");
    expect(body.services.green_b_outbound.state).toBe("available");
    expect(body.services.green_b_outbound.reasons).not.toContain("lookup_failed");
  }),
);

it.effect(
  "later pages cannot renew early validation; final departure/horizon use the final clock",
  () => {
    let advanced = false;

    return Effect.gen(function* () {
      yield* TestClock.setTime(referenceAt * 1000);
      const api = yield* client();
      const body = yield* api.snapshot.get();
      expect(body.clock.referenceAt).toBe(referenceAt + 2);
      const departures = body.services.green_b_inbound.departures;
      expect(departures.map((d) => d.departureAt)).toEqual([referenceAt + 2, referenceAt + 5402]);
      expect(departures.map((d) => d.validatedAt)).toEqual([referenceAt, referenceAt]);
      expect(departures.map((d) => d.validUntil)).toEqual([
        referenceAt + 86400,
        referenceAt + 86400,
      ]);
    }).pipe(
      Effect.provide(
        outcomes((request, url) =>
          Effect.gen(function* () {
            if (!isToday(url)) return yield* reply(request);

            if (url.searchParams.get("page[offset]") === "0") {
              const next = new URL(url);
              next.searchParams.set("page[offset]", "500");

              return yield* reply(
                request,
                page(
                  [
                    record(url, "past-at-final", referenceAt + 1),
                    record(url, "equal-at-final", referenceAt + 2),
                    record(url, "horizon-at-final", referenceAt + 5402),
                  ],
                  next.href,
                ),
              );
            }

            if (!advanced) {
              advanced = true;
              yield* TestClock.setTime((referenceAt + 2) * 1000);
            }

            return yield* reply(request);
          }),
        ),
      ),
    );
  },
);

// HttpApiTest rc.112 omits pre-response handlers; exercise actual Web serialization here.
it("real source Web composition keeps auth/no-store and all-unavailable HTTP 200", async () => {
  let count = 0;

  const web = makeWebHandler(
    outcomes((request) => {
      count++;

      return reply(request, {}, 503);
    }),
    auth,
  );

  try {
    const denied = await web.handler(new Request("http://localhost/v1/snapshot"));
    expect(denied.status).toBe(401);
    expect(denied.headers.get("cache-control")).toBe("no-store");
    await denied.text();
    expect(count).toBe(0);

    const response = await web.handler(
      new Request("http://localhost/v1/snapshot", {
        headers: { authorization: `Bearer ${key}` },
      }),
    );

    const text = await response.text();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(new TextEncoder().encode(text).byteLength).toBeLessThanOrEqual(8192);
    expect(text).not.toContain("synthetic-mbta-key");
    expect(count).toBe(12);
  } finally {
    await web.dispose();
  }
});
