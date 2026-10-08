import { expect, it } from "@effect/vitest";
import { ConfigProvider, Deferred, Effect, Exit, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientError,
  HttpClientResponse,
} from "effect/unstable/http";
import { MbtaSource } from "../src/mbta-source.ts";

import type { JsonObject, JsonWire } from "./helpers/json-wire.ts";

const key = "synthetic-mbta-secret";

// Source-backed serializer shapes, not recorded live fixtures. See the adjacent evidence note.
const record = (
  attributes: JsonObject = {},
  type = "prediction",
  stop = "70120",
  route = "Green-B",
  direction = 1,
) => ({
  id: "opaque-id",
  type,
  attributes: {
    arrival_time: "2026-09-07T00:01:00-04:00",
    departure_time: "2026-09-07T00:02:00-04:00",
    direction_id: direction,
    stop_sequence: 12,
    ...attributes,
  },
  relationships: {
    route: { data: { type: "route", id: route } },
    stop: { data: { type: "stop", id: stop } },
    trip: { data: { type: "trip", id: "trip-1" } },
  },
});

const page = (data: JsonWire[] = [], next: string | null = null) => ({
  data,
  links: { first: "ignored", last: "ignored", prev: null, next },
});

const response = (body: JsonWire, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });

type Transport = Parameters<typeof HttpClient.make>[0];

const fixture = (
  transport: Transport,
  config: { readonly MBTA_API_KEY?: string | null } = { MBTA_API_KEY: key },
) =>
  MbtaSource.layer.pipe(
    Layer.provide(Layer.succeed(HttpClient.HttpClient, HttpClient.make(transport))),
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(config))),
  );

const serve = (body: JsonWire, status = 200, headers: Record<string, string> = {}) =>
  fixture((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, response(body, status, headers))),
  );

const get = Effect.gen(function* () {
  return yield* (yield* MbtaSource.Service).predictions("green_b_inbound", 10000);
});

const nextUrl = (url: URL, offset = 500) => {
  const next = new URL(url);
  next.searchParams.set("page[offset]", String(offset));

  return next.href;
};

for (const [service, route, stop, direction] of [
  ["green_b_inbound", "Green-B", "70120", 1],
  ["green_b_outbound", "Green-B", "70121", 0],
  ["65_inbound", "65", "1272", 1],
] as const) {
  it.effect(`constructs isolated ${service} prediction and dated full-day requests`, () => {
    const requests: URL[] = [];

    return Effect.gen(function* () {
      const source = yield* MbtaSource.Service;
      const predicted = yield* source.predictions(service, 10000);
      expect(predicted.coverage).toBe("complete");
      const day = MbtaSource.ServiceDay.make("2026-09-06");
      const scheduled = yield* source.timetable(service, day, 10000);
      expect(scheduled.coverage).toBe("complete");
      expect(scheduled.facts[0]?.identity.serviceDay).toBe(day);
      expect(predicted.facts[0]?.identity.unresolved).toEqual(["service_day"]);
      expect(requests.map((u) => u.pathname)).toEqual(["/predictions", "/schedules"]);
      expect(requests[0]?.searchParams.has("filter[date]")).toBe(false);
      expect(requests[1]?.searchParams.get("filter[date]")).toBe(day);
      expect(requests[0]?.searchParams.get("filter[revenue]")).toBe("REVENUE,NON_REVENUE");
      expect(requests[1]?.searchParams.has("filter[revenue]")).toBe(false);
    }).pipe(
      Effect.provide(
        fixture((request, url) => {
          requests.push(url);
          expect(request.headers["x-api-key"]).toBe(key);
          expect(request.headers["mbta-version"]).toBe("2021-01-09");
          expect(url.href).not.toContain(key);
          expect(url.searchParams.get("filter[route]")).toBe(route);
          expect(url.searchParams.get("filter[stop]")).toBe(stop);
          expect(url.searchParams.get("filter[direction_id]")).toBe(String(direction));
          expect(url.searchParams.get("page[limit]")).toBe("500");
          expect(url.searchParams.get("page[offset]")).toBe("0");
          expect([...url.searchParams.keys()].some((k) => k.includes("time"))).toBe(false);
          expect(request.headers["if-modified-since"]).toBeUndefined();

          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              response(
                page([
                  record(
                    {},
                    url.pathname === "/predictions" ? "prediction" : "schedule",
                    stop,
                    route,
                    direction,
                  ),
                ]),
              ),
            ),
          );
        }),
      ),
    );
  });
}

for (const config of [
  {},
  { MBTA_API_KEY: "" },
  { MBTA_API_KEY: " " },
  { MBTA_API_KEY: "secret\nmarker" },
  { MBTA_API_KEY: null },
]) {
  it.effect(`rejects invalid configuration ${JSON.stringify(config)}`, () =>
    Effect.gen(function* () {
      let calls = 0;

      const exit = yield* Effect.exit(
        get.pipe(
          Effect.provide(
            fixture((request) => {
              calls++;

              return Effect.succeed(HttpClientResponse.fromWeb(request, response(page())));
            }, config),
          ),
        ),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      expect(calls).toBe(0);
      expect(JSON.stringify(exit)).not.toContain("secret\\nmarker");
    }),
  );
}

it.effect(
  "preserves null/missing departures, cancellation, NO_DATA and raw uncertainty without eligibility",
  () =>
    Effect.gen(function* () {
      const result = yield* get;
      expect(result.coverage).toBe("complete");
      expect(result.sourceRecords).toBe(8);
      expect(result.facts.map((f) => f.source.attributes.schedule_relationship)).toEqual([
        "CANCELLED",
        "SKIPPED",
        "NO_DATA",
        "ADDED",
        "UNSCHEDULED",
        null,
        undefined,
        "FUTURE_VALUE",
      ]);
      expect(result.facts.map((f) => f.source.attributes.departure_uncertainty)).toEqual([
        60,
        120,
        360,
        300,
        301,
        302,
        null,
        -1,
      ]);
      expect(result.facts[0]?.source.attributes.departure_time).toBeNull();
      expect(result.facts[0]?.source.attributes.revenue).toBe("NON_REVENUE");
      expect(result.facts[6]?.source.attributes.departure_time).toBeUndefined();
      expect(result.facts[7]?.uninterpreted).toEqual([
        "schedule_relationship",
        "revenue",
        "update_type",
      ]);
      expect(result.facts.every((f) => f.identity.serviceDay === null)).toBe(true);
    }).pipe(
      Effect.provide(
        serve(
          page([
            ...["CANCELLED", "SKIPPED", "NO_DATA", "ADDED", "UNSCHEDULED", null].map(
              (relationship, i) =>
                record({
                  arrival_time: null,
                  departure_time: null,
                  schedule_relationship: relationship,
                  revenue: "NON_REVENUE",
                  departure_uncertainty: [60, 120, 360, 300, 301, 302][i],
                }),
            ),
            record({ departure_time: undefined, departure_uncertainty: null }),
            record({
              schedule_relationship: "FUTURE_VALUE",
              revenue: "FUTURE_REVENUE",
              update_type: "FUTURE_UPDATE",
              departure_uncertainty: -1,
              extra: { ignored: true },
            }),
          ]),
        ),
      ),
    ),
);

for (const [day, time] of [
  ["2017-11-03", "2017-11-04T00:00:01-04:00"],
  ["2017-11-05", "2017-11-05T01:00:00-05:00"],
  ["2017-03-12", "2017-03-12T12:00:00-04:00"],
] as const) {
  it.effect(`keeps explicit service day ${day} independent of timestamp ${time}`, () =>
    Effect.gen(function* () {
      const result = yield* (yield* MbtaSource.Service).timetable(
        "green_b_inbound",
        MbtaSource.ServiceDay.make(day),
        10000,
      );

      expect(result.facts[0]?.identity).toEqual({
        serviceDay: day,
        trip: "trip-1",
        stop: "70120",
        stopSequence: null,
        unresolved: ["stop_sequence"],
      });
      expect(result.facts[0]?.source.attributes).toMatchObject({
        departure_time: time,
        pickup_type: 1,
        drop_off_type: 99,
        timepoint: false,
        stop_headsign: "Source headsign",
      });
      expect(result.facts[0]?.uninterpreted).toEqual(["drop_off_type"]);
    }).pipe(
      Effect.provide(
        serve(
          page([
            record(
              {
                departure_time: time,
                stop_sequence: undefined,
                pickup_type: 1,
                drop_off_type: 99,
                timepoint: false,
                stop_headsign: "Source headsign",
              },
              "schedule",
            ),
          ]),
        ),
      ),
    ),
  );
}

it.effect("retains siblings, counts malformed and scope-mismatched records separately", () =>
  Effect.gen(function* () {
    const result = yield* get;
    expect(result.coverage).toBe("complete");
    expect(result.sourceRecords).toBe(5);
    expect(result.malformedRecords).toBe(2);
    expect(result.scopeMismatches).toBe(2);
    expect(result.facts.map((f) => f.scopeMatches)).toEqual([true, false, false]);
    expect(JSON.stringify(result.diagnostics)).not.toContain(key);
  }).pipe(
    Effect.provide(
      serve(
        page([
          record(),
          record({ departure_time: key }),
          null,
          record({}, "prediction", "70121"),
          record({ direction_id: 0 }),
        ]),
      ),
    ),
  ),
);

for (const [name, body, coverage, count] of [
  ["empty absent links", { data: [] }, "complete", 0],
  ["empty explicit links", page(), "complete", 0],
  ["all unusable", page([null]), "complete", 1],
  ["unreadable envelope", { data: null }, "failed", 0],
  ["nonempty missing links", { data: [record()] }, "incomplete", 1],
  ["nonempty empty links", { data: [record()], links: {} }, "incomplete", 1],
] as const) {
  it.effect(name, () =>
    Effect.gen(function* () {
      const result = yield* get;
      expect(result.coverage).toBe(coverage);
      expect(result.sourceRecords).toBe(count);
    }).pipe(Effect.provide(serve(body))),
  );
}

// User-observed HTTP 200 links only; the source record remains synthetic.
const observedTerminalUrl =
  "https://api-v3.mbta.com/predictions?filter[direction_id]=1&filter[revenue]=REVENUE%2CNON_REVENUE&filter[route]=Green-B&filter[stop]=70120&page[limit]=500&page[offset]=0";

it.effect("completes user-observed omitted-next terminal links with a synthetic fact", () =>
  Effect.gen(function* () {
    const result = yield* get;
    expect(result.facts).toHaveLength(1);
    expect(result.sourceRecords).toBe(1);
    expect(result.diagnostics).toEqual([]);
    expect(result.coverage).toBe("complete");
  }).pipe(
    Effect.provide(
      serve({ data: [record()], links: { first: observedTerminalUrl, last: observedTerminalUrl } }),
    ),
  ),
);

for (const count of [0, 1, 500]) {
  it.effect(`completes an omitted-next second page with ${count} synthetic records`, () => {
    let calls = 0;

    return Effect.gen(function* () {
      const result = yield* get;
      expect(calls).toBe(2);
      expect(result.coverage).toBe("complete");
      expect(result.sourceRecords).toBe(1 + count);
      expect(result.facts).toHaveLength(1 + count);
      expect(result.diagnostics).toEqual([]);
    }).pipe(
      Effect.provide(
        fixture((request, url) => {
          calls++;

          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              response(
                calls === 1
                  ? page([record()], nextUrl(url))
                  : {
                      data: Array.from({ length: count }, () => record()),
                      links: { first: nextUrl(url, 0), last: url.href, prev: nextUrl(url, 0) },
                    },
              ),
            ),
          );
        }),
      ),
    );
  });
}

for (const links of [
  { first: observedTerminalUrl, last: observedTerminalUrl },
  { first: observedTerminalUrl, last: nextUrl(new URL(observedTerminalUrl), 1000) },
  { first: observedTerminalUrl, last: nextUrl(new URL(observedTerminalUrl)), prev: null },
]) {
  it.effect("retains both pages when omitted-next second-page metadata conflicts", () => {
    let calls = 0;

    return Effect.gen(function* () {
      const result = yield* get;
      expect(calls).toBe(2);
      expect(result.coverage).toBe("incomplete");
      expect(result.facts).toHaveLength(2);
      expect(result.diagnostics.at(-1)?.code).toBe("pagination");
    }).pipe(
      Effect.provide(
        fixture((request, url) => {
          calls++;

          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              response(calls === 1 ? page([record()], nextUrl(url)) : { data: [record()], links }),
            ),
          );
        }),
      ),
    );
  });
}

const unsafeTerminalUrls = [
  "not a URL",
  observedTerminalUrl.replace("api-v3.mbta.com", "evil.example"),
  observedTerminalUrl.replace("https:", "http:"),
  observedTerminalUrl.replace("/predictions?", "/schedules?"),
  observedTerminalUrl.replace("70120", "70121"),
  observedTerminalUrl.replace("REVENUE%2CNON_REVENUE", "REVENUE"),
  observedTerminalUrl.replace("page[limit]=500", "page[limit]=1"),
  observedTerminalUrl.replace("page[offset]=0", "page[offset]=500"),
  observedTerminalUrl.replace("page[offset]=0", "page[offset]=00"),
  `${observedTerminalUrl}&filter[stop]=70120`,
  `${observedTerminalUrl}&api_key=${key}`,
  `${observedTerminalUrl}#${key}`,
  observedTerminalUrl.replace("https://", `https://${key}@`),
];

for (const field of ["first", "last"] as const) {
  for (const value of [undefined, null, 12, {}, ...unsafeTerminalUrls]) {
    it.effect(
      `rejects malformed/unsafe omitted-next ${field} evidence ${JSON.stringify(value)}`,
      () =>
        Effect.gen(function* () {
          for (const data of [[], [record()]]) {
            const result = yield* get.pipe(
              Effect.provide(
                serve({
                  data,
                  links: { first: observedTerminalUrl, last: observedTerminalUrl, [field]: value },
                }),
              ),
            );

            expect(result.coverage).toBe("incomplete");
            expect(result.sourceRecords).toBe(data.length);
            expect(result.facts).toHaveLength(data.length);
            expect(result.diagnostics.at(-1)?.code).toBe("pagination");
            expect(JSON.stringify(result.diagnostics)).not.toContain(key);
          }
        }),
    );
  }
}

for (const prev of [observedTerminalUrl, "invalid", 1]) {
  it.effect("rejects conflicting previous-page evidence on omitted-next first page", () =>
    Effect.gen(function* () {
      const result = yield* get;
      expect(result.coverage).toBe("incomplete");
      expect(result.facts).toHaveLength(1);
      expect(result.diagnostics.at(-1)?.code).toBe("pagination");
    }).pipe(
      Effect.provide(
        serve({
          data: [record()],
          links: { first: observedTerminalUrl, last: observedTerminalUrl, prev },
        }),
      ),
    ),
  );
}

it.effect("traverses two source-shaped pages and retains facts on later failure", () =>
  Effect.gen(function* () {
    for (const failed of [false, true]) {
      let calls = 0;

      const result = yield* get.pipe(
        Effect.provide(
          fixture((request, url) => {
            calls++;

            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                response(
                  calls === 1 ? page([record()], nextUrl(url)) : page([record()]),
                  calls === 2 && failed ? 503 : 200,
                ),
              ),
            );
          }),
        ),
      );

      expect(calls).toBe(2);
      expect(result.coverage).toBe(failed ? "incomplete" : "complete");
      expect(result.facts.length).toBe(failed ? 1 : 2);
    }
  }),
);

for (const mutate of [
  (u: URL) => {
    u.searchParams.set("page[offset]", "1000");
  },
  (u: URL) => {
    u.searchParams.delete("filter[revenue]");
  },
  (u: URL) => {
    u.searchParams.set("filter[revenue]", "REVENUE");
  },
  (u: URL) => {
    u.hostname = "evil.example";
  },
  (u: URL) => {
    u.pathname = "/schedules";
  },
  (u: URL) => {
    u.searchParams.set("filter[stop]", "70121");
  },
  (u: URL) => {
    u.searchParams.append("filter[stop]", "70120");
  },
  (u: URL) => {
    u.searchParams.set("api_key", key);
  },
  (u: URL) => {
    u.username = key;
  },
  (u: URL) => {
    u.hash = key;
  },
  (u: URL) => {
    u.searchParams.set("page[offset]", "0");
  },
]) {
  it.effect(
    "rejects unsafe/scope-changing/repeated pagination without forwarding credentials",
    () => {
      let calls = 0;

      return Effect.gen(function* () {
        const result = yield* get;
        expect(calls).toBe(1);
        expect(result.coverage).toBe("incomplete");
        expect(result.diagnostics.at(-1)?.code).toBe("pagination");
        expect(JSON.stringify(result.diagnostics)).not.toContain(key);
      }).pipe(
        Effect.provide(
          fixture((request, url) => {
            calls++;
            const next = new URL(nextUrl(url));
            mutate(next);

            return Effect.succeed(
              HttpClientResponse.fromWeb(request, response(page([record()], next.href))),
            );
          }),
        ),
      );
    },
  );
}

it.effect("marks a third required page incomplete and performs only two calls", () => {
  let calls = 0;

  return Effect.gen(function* () {
    const result = yield* get;
    expect(calls).toBe(2);
    expect(result.facts.length).toBe(2);
    expect(result.diagnostics.at(-1)?.code).toBe("page_limit");
  }).pipe(
    Effect.provide(
      fixture((request, url) => {
        calls++;

        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            response(page([record()], nextUrl(url, calls * 500))),
          ),
        );
      }),
    ),
  );
});

it.effect("rejects upstream record cap violations rather than truncating into success", () =>
  Effect.gen(function* () {
    const result = yield* get;
    expect(result.coverage).toBe("incomplete");
    expect(result.sourceRecords).toBe(501);
    expect(result.facts).toEqual([]);
    expect(result.diagnostics.at(-1)?.code).toBe("record_limit");
  }).pipe(Effect.provide(serve(page(Array.from({ length: 501 }, () => record()))))),
);

for (const length of [undefined, "1", "99999999"]) {
  it.effect(`caps streamed bytes before buffering regardless of Content-Length ${length}`, () => {
    let pulled = 0;
    let cancelled = false;

    return Effect.gen(function* () {
      const result = yield* get;
      expect(result.diagnostics.at(-1)?.code).toBe("byte_limit");
      expect(result.coverage).toBe("failed");
      expect(pulled).toBeLessThanOrEqual(18);
      expect(cancelled).toBe(true);
    }).pipe(
      Effect.provide(
        fixture((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(
                new ReadableStream({
                  pull(controller) {
                    pulled++;
                    controller.enqueue(new Uint8Array(65536));
                  },
                  cancel() {
                    cancelled = true;
                  },
                }),
                { headers: length === undefined ? {} : { "content-length": length } },
              ),
            ),
          ),
        ),
      ),
    );
  });
}

for (const status of [400, 401, 403, 429, 500, 503, 304, 302, 307]) {
  it.effect(`keeps HTTP ${status} typed and secret-free, never retries`, () => {
    let calls = 0;

    return Effect.gen(function* () {
      const result = yield* get;
      expect(calls).toBe(1);
      expect(result.coverage).toBe("failed");
      expect(result.diagnostics.at(-1)?.code).toBe(
        status === 302 || status === 307 ? "redirect" : "http",
      );
      expect(result.metadata[0]?.status).toBe(status);
      expect(JSON.stringify(result)).not.toContain(key);
      expect(result.metadata[0]?.headers["retry-after"]?.length).toBeLessThanOrEqual(256);
    }).pipe(
      Effect.provide(
        fixture((request) => {
          calls++;

          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(
                status === 304
                  ? null
                  : JSON.stringify({ errors: [{ code: "no_service", detail: key }] }),
                {
                  status,
                  headers: {
                    location: `https://evil.example/${key}`,
                    "retry-after": `${key}${"1".repeat(1000)}`,
                    "last-modified": "Sun, 06 Sep 2026 23:07:05 GMT",
                    "x-ratelimit-remaining": "14",
                  },
                },
              ),
            ),
          );
        }),
      ),
    );
  });
}

it.effect("sanitizes network failures without retaining their causes or requests", () =>
  Effect.gen(function* () {
    const result = yield* get;
    expect(result.diagnostics.at(-1)?.code).toBe("transport");
    expect(JSON.stringify(result)).not.toContain(key);
  }).pipe(
    Effect.provide(
      fixture((request) =>
        Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request, cause: new Error(key) }),
          }),
        ),
      ),
    ),
  ),
);

it.effect("malformed successful JSON is not empty", () =>
  Effect.gen(function* () {
    const result = yield* get;
    expect(result.coverage).toBe("failed");
    expect(result.diagnostics.at(-1)?.code).toBe("envelope");
  }).pipe(
    Effect.provide(
      fixture((request) => Effect.succeed(HttpClientResponse.fromWeb(request, new Response(key)))),
    ),
  ),
);

it.effect("bounds malformed-record diagnostics without manufacturing empty data", () =>
  Effect.gen(function* () {
    const result = yield* get;
    expect(result.sourceRecords).toBe(500);
    expect(result.malformedRecords).toBe(500);
    expect(result.facts).toEqual([]);
    expect(result.coverage).toBe("complete");
    expect(result.diagnostics.length).toBe(32);
  }).pipe(Effect.provide(serve(page(Array.from({ length: 500 }, () => null))))),
);

it.effect("starting page two does not renew the absolute deadline", () =>
  Effect.gen(function* () {
    const firstStarted = yield* Deferred.make<void>();
    const releaseFirst = yield* Deferred.make<void>();
    const secondStarted = yield* Deferred.make<void>();
    let calls = 0;

    const fiber = yield* get.pipe(
      Effect.provide(
        fixture((request, url) =>
          Effect.gen(function* () {
            calls++;

            if (calls === 1) {
              yield* Deferred.succeed(firstStarted, undefined);
              yield* Deferred.await(releaseFirst);

              return HttpClientResponse.fromWeb(request, response(page([record()], nextUrl(url))));
            }

            yield* Deferred.succeed(secondStarted, undefined);

            return yield* Effect.never;
          }),
        ),
      ),
      Effect.forkChild,
    );

    yield* Deferred.await(firstStarted);
    yield* TestClock.adjust(9000);
    yield* Deferred.succeed(releaseFirst, undefined);
    yield* Deferred.await(secondStarted);
    yield* TestClock.adjust(1000);
    const result = yield* Fiber.join(fiber);
    expect(result.coverage).toBe("incomplete");
    expect(result.facts.length).toBe(1);
    expect(result.diagnostics.at(-1)?.code).toBe("timeout");
    expect(calls).toBe(2);
  }),
);

it.effect("an expired deadline starts no HTTP work", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(10000);
    const result = yield* get;
    expect(result.diagnostics.at(-1)?.code).toBe("timeout");
  }).pipe(Effect.provide(fixture(() => Effect.die("must not execute")))),
);

for (const interrupt of [false, true]) {
  it.effect(
    `${interrupt ? "caller interruption" : "shared deadline"} stops the second page and cleans up`,
    () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        let calls = 0;
        const signals: AbortSignal[] = [];

        const task = get.pipe(
          Effect.provide(
            fixture((request, url, signal) => {
              calls++;
              signals.push(signal);

              if (calls === 1)
                return Effect.succeed(
                  HttpClientResponse.fromWeb(request, response(page([record()], nextUrl(url)))),
                );

              return Effect.gen(function* () {
                yield* Deferred.succeed(started, undefined);

                return yield* Effect.never;
              });
            }),
          ),
        );

        const fiber = yield* task.pipe(Effect.forkChild);
        yield* Deferred.await(started);
        expect(signals[0]?.aborted).toBe(true);
        expect(signals[1]?.aborted).toBe(false);

        if (interrupt) {
          yield* Fiber.interrupt(fiber);
          expect(Exit.hasInterrupts(yield* Fiber.await(fiber))).toBe(true);
        } else {
          yield* TestClock.adjust(10000);
          const result = yield* Fiber.join(fiber);
          expect(result.coverage).toBe("incomplete");
          expect(result.facts.length).toBe(1);
          expect(result.diagnostics.at(-1)?.code).toBe("timeout");
        }

        expect(signals[1]?.aborted).toBe(true);
        yield* TestClock.adjust(20000);
        expect(calls).toBe(2);
      }),
  );
}

it.effect("deadline covers stalled body consumption and cancels its stream", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    let cancelled = false;

    const fiber = yield* get.pipe(
      Effect.provide(
        fixture((request) =>
          Effect.gen(function* () {
            yield* Deferred.succeed(started, undefined);

            return HttpClientResponse.fromWeb(
              request,
              new Response(
                new ReadableStream({
                  cancel() {
                    cancelled = true;
                  },
                }),
              ),
            );
          }),
        ),
      ),
      Effect.forkChild,
    );

    yield* Deferred.await(started);
    yield* TestClock.adjust(10000);
    const result = yield* Fiber.join(fiber);
    expect(result.coverage).toBe("failed");
    expect(result.diagnostics.at(-1)?.code).toBe("timeout");
    expect(cancelled).toBe(true);
  }),
);

for (const stop of ["byte_limit", "timeout", "interrupt"] as const) {
  it.effect(`${stop} aborts before awaiting body cancellation`, () =>
    Effect.gen(function* () {
      const reading = yield* Deferred.make<void>();
      const events: string[] = [];
      const signals: AbortSignal[] = [];

      const fiber = yield* get.pipe(
        Effect.provide(
          fixture((request, _url, signal) => {
            signals.push(signal);

            const aborted = new Promise<void>((resolve) => {
              signal.addEventListener(
                "abort",
                () => {
                  events.push("abort");
                  resolve();
                },
                { once: true },
              );
            });

            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response(
                  new ReadableStream<Uint8Array>(
                    {
                      pull(controller) {
                        Deferred.doneUnsafe(reading, Effect.void);

                        if (stop === "byte_limit")
                          controller.enqueue(new Uint8Array(1024 * 1024 + 1));
                      },
                      async cancel() {
                        events.push("cancel");
                        await aborted;
                        events.push("cancel settled");
                      },
                    },
                    { highWaterMark: 0 },
                  ),
                ),
              ),
            );
          }),
        ),
        Effect.forkChild,
      );

      yield* Deferred.await(reading);

      if (stop !== "byte_limit") expect(signals[0]?.aborted).toBe(false);

      if (stop === "interrupt") {
        yield* Fiber.interrupt(fiber);
        expect(Exit.hasInterrupts(yield* Fiber.await(fiber))).toBe(true);
      } else {
        if (stop === "timeout") yield* TestClock.adjust(10000);
        const result = yield* Fiber.join(fiber);
        expect(result.coverage).toBe("failed");
        expect(result.diagnostics.at(-1)?.code).toBe(stop);
      }

      expect(signals[0]?.aborted).toBe(true);
      expect(events).toEqual(["abort", "cancel", "cancel settled"]);
      yield* TestClock.adjust(20000);
      expect(signals).toHaveLength(1);
    }),
  );
}

it.effect("forces Fetch transport manual redirects through the same real-service seam", () =>
  Effect.gen(function* () {
    const source = yield* MbtaSource.Service;
    const result = yield* source.predictions("green_b_inbound", 10000);
    expect(result.diagnostics.at(-1)?.code).toBe("redirect");
  }).pipe(
    Effect.provide(
      MbtaSource.layer.pipe(
        Layer.provide(FetchHttpClient.layer),
        Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ MBTA_API_KEY: key }))),
      ),
    ),
    Effect.provideService(FetchHttpClient.Fetch, async (_url, options) => {
      expect(options?.redirect).toBe("manual");

      return new Response(null, { status: 302, headers: { location: "https://evil.example" } });
    }),
  ),
);

// Conditional revalidation against exact cached representations.
const lm = "Sun, 06 Sep 2026 23:07:05 GMT";

const conditional304 = new Response(null, { status: 304, headers: { "last-modified": lm } });

it.effect("revalidates a cached page with If-Modified-Since and accepts a matching 304", () => {
  const seen: Array<string | undefined> = [];

  return Effect.gen(function* () {
    const source = yield* MbtaSource.Service;
    const first = yield* source.predictions("green_b_inbound", 10000);
    expect(first.coverage).toBe("complete");
    expect(seen).toEqual([undefined]);
    const second = yield* source.predictions("green_b_inbound", 10000);
    expect(second.coverage).toBe("complete");
    expect(second.diagnostics).toEqual([]);
    expect(second.metadata[0]?.status).toBe(304);
    // The conditional request carried exactly the cached validator.
    expect(seen).toEqual([undefined, lm]);
    // The facts come from the exact cached representation.
    expect(second.facts[0]?.source).toEqual(first.facts[0]?.source);
    // A third lookup revalidates again: no automatic validation renewal from
    // Last-Modified alone, only through the conditional traversal.
    const third = yield* source.predictions("green_b_inbound", 10000);
    expect(third.coverage).toBe("complete");
    expect(third.metadata[0]?.status).toBe(304);
    expect(seen).toEqual([undefined, lm, lm]);
  }).pipe(
    Effect.provide(
      fixture((request) => {
        const since = request.headers["if-modified-since"];
        seen.push(since);

        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            since === lm
              ? conditional304
              : new Response(JSON.stringify(page([record()])), {
                  status: 200,
                  headers: { "last-modified": lm },
                }),
          ),
        );
      }),
    ),
  );
});

it.effect("evicts old dated page bodies while retaining recent conditional chains", () => {
  const seen: Array<string | undefined> = [];

  return Effect.gen(function* () {
    const source = yield* MbtaSource.Service;

    const lookup = (date: number) =>
      source.timetable(
        "green_b_inbound",
        MbtaSource.ServiceDay.make(`2026-09-${String(date).padStart(2, "0")}`),
        10000,
      );

    // Twelve two-page scopes fit; a thirteenth dated scope must evict old bodies.
    for (let date = 1; date <= 12; date++) {
      expect((yield* lookup(date)).coverage).toBe("complete");
    }

    expect(seen).toEqual(Array.from({ length: 24 }, () => undefined));

    for (let date = 1; date <= 12; date++) {
      const cached = yield* lookup(date);
      expect(cached.coverage).toBe("complete");
      expect(cached.metadata.map((m) => m.status)).toEqual([304, 304]);
    }

    expect((yield* lookup(13)).coverage).toBe("complete");
    const recent = yield* lookup(12);
    expect(recent.coverage).toBe("complete");
    expect(recent.metadata.map((m) => m.status)).toEqual([304, 304]);
    expect(recent.facts).toHaveLength(2);
    const evicted = yield* lookup(1);
    expect(evicted.coverage).toBe("complete");
    expect(evicted.metadata.map((m) => m.status)).toEqual([200, 200]);
    expect(seen.slice(-6)).toEqual([undefined, undefined, lm, lm, undefined, undefined]);
    // The unconditional refill establishes exact representations again.
    expect((yield* lookup(1)).metadata.map((m) => m.status)).toEqual([304, 304]);
  }).pipe(
    Effect.provide(
      fixture((request, url) => {
        const since = request.headers["if-modified-since"];
        seen.push(since);

        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            since === lm
              ? conditional304
              : response(
                  page(
                    [record({}, "schedule")],
                    url.searchParams.get("page[offset]") === "0" ? nextUrl(url) : null,
                  ),
                  200,
                  { "last-modified": lm },
                ),
          ),
        );
      }),
    ),
  );
});

it.effect("does not condition requests on an unusable Last-Modified validator", () => {
  const seen: Array<string | undefined> = [];

  return Effect.gen(function* () {
    const source = yield* MbtaSource.Service;
    const first = yield* source.predictions("green_b_inbound", 10000);
    expect(first.coverage).toBe("complete");
    const second = yield* source.predictions("green_b_inbound", 10000);
    expect(second.coverage).toBe("complete");
    // A non-IMF-fixdate value is never a usable validator, so no cached
    // representation exists and no request is ever conditional.
    expect(seen).toEqual([undefined, undefined]);
  }).pipe(
    Effect.provide(
      fixture((request) => {
        seen.push(request.headers["if-modified-since"]);

        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(JSON.stringify(page([record()])), {
              status: 200,
              headers: { "last-modified": "yesterday-ish" },
            }),
          ),
        );
      }),
    ),
  );
});

it.effect("a 304 for a different representation context is not successful validation", () => {
  const seen: Array<string | undefined> = [];

  return Effect.gen(function* () {
    const source = yield* MbtaSource.Service;
    yield* source.timetable("green_b_inbound", MbtaSource.ServiceDay.make("2026-09-06"), 10000);

    // A different explicit service day is a different request identity: the
    // cached representation must not be re-served for it.
    const other = yield* source.timetable(
      "green_b_inbound",
      MbtaSource.ServiceDay.make("2026-09-07"),
      10000,
    );

    expect(seen).toEqual([undefined, undefined]);
    expect(other.coverage).toBe("failed");
    expect(other.diagnostics.at(-1)?.code).toBe("http");
    expect(other.diagnostics.at(-1)?.status).toBe(304);
  }).pipe(
    Effect.provide(
      fixture((request) => {
        seen.push(request.headers["if-modified-since"]);

        return Effect.succeed(
          HttpClientResponse.fromWeb(request, new Response(null, { status: 304 })),
        );
      }),
    ),
  );
});

it.effect("reconstructs an omitted-next terminal page from the cached representation", () => {
  const seen: Array<string | undefined> = [];

  return Effect.gen(function* () {
    const source = yield* MbtaSource.Service;
    const first = yield* source.predictions("green_b_inbound", 10000);
    expect(first.coverage).toBe("complete");
    expect(first.facts).toHaveLength(1);
    const second = yield* source.predictions("green_b_inbound", 10000);
    // The 304 page's cached pagination chain is revalidated end to end,
    // including the observed omitted-next terminal metadata.
    expect(second.coverage).toBe("complete");
    expect(second.diagnostics).toEqual([]);
    expect(second.facts).toHaveLength(1);
    expect(second.metadata[0]?.status).toBe(304);
    expect(seen).toEqual([undefined, lm]);
  }).pipe(
    Effect.provide(
      fixture((request) => {
        seen.push(request.headers["if-modified-since"]);
        const conditional = request.headers["if-modified-since"] === lm;

        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            conditional
              ? conditional304
              : new Response(
                  JSON.stringify({
                    data: [record()],
                    links: { first: observedTerminalUrl, last: observedTerminalUrl },
                  }),
                  { status: 200, headers: { "last-modified": lm } },
                ),
          ),
        );
      }),
    ),
  );
});

it.effect("follows a mixed 200/304 chain instead of assuming the cached page count", () => {
  const seen: Array<string | undefined> = [];
  let calls = 0;
  const freshLm = "Sun, 06 Sep 2026 23:37:05 GMT";

  return Effect.gen(function* () {
    const source = yield* MbtaSource.Service;
    const first = yield* source.predictions("green_b_inbound", 10000);
    expect(first.coverage).toBe("complete");
    expect(first.facts).toHaveLength(2);
    const second = yield* source.predictions("green_b_inbound", 10000);
    // Page 1 revalidated from cache; page 2 changed and came back as a fresh
    // 200 with its own validator. The chain still completed as one traversal.
    expect(second.coverage).toBe("complete");
    expect(second.metadata.map((m) => m.status)).toEqual([304, 200]);
    expect(second.facts).toHaveLength(2);
    expect(seen).toEqual([undefined, undefined, lm, lm]);
    const third = yield* source.predictions("green_b_inbound", 10000);
    // Both pages now revalidate against their own cached validators.
    expect(third.coverage).toBe("complete");
    expect(third.metadata.map((m) => m.status)).toEqual([304, 304]);
    expect(seen).toEqual([undefined, undefined, lm, lm, lm, freshLm]);
  }).pipe(
    Effect.provide(
      fixture((request, url) => {
        seen.push(request.headers["if-modified-since"]);
        calls++;
        // Only the second traversal's second page changed; from then on it
        // carries its own fresh validator while page 1 stays revalidatable on lm.
        const lastModified = calls === 4 || calls === 6 ? freshLm : lm;
        const conditional = request.headers["if-modified-since"] === lastModified;

        const body =
          calls === 1
            ? page([record()], nextUrl(url))
            : calls === 2
              ? page([record()])
              : calls === 3
                ? page([record()], nextUrl(url))
                : // The changed second page: same chain position, fresh content.
                  page([record({ departure_time: "2026-09-07T00:09:00-04:00" })]);

        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            conditional
              ? new Response(null, { status: 304, headers: { "last-modified": lastModified } })
              : new Response(JSON.stringify(body), {
                  status: 200,
                  headers: { "last-modified": lastModified },
                }),
          ),
        );
      }),
    ),
  );
});

it.effect("a later-page failure discards staged representations from the same traversal", () => {
  const seen: Array<string | undefined> = [];
  let calls = 0;
  const changedLm = "Sun, 06 Sep 2026 23:37:05 GMT";

  return Effect.gen(function* () {
    const source = yield* MbtaSource.Service;
    const first = yield* source.predictions("green_b_inbound", 10000);
    expect(first.coverage).toBe("complete");
    const second = yield* source.predictions("green_b_inbound", 10000);
    // Page 1 changed (staged) but page 2 failed: incomplete, nothing renewed.
    expect(second.coverage).toBe("incomplete");
    expect(second.metadata.map((m) => m.status)).toEqual([200, 503]);
    const third = yield* source.predictions("green_b_inbound", 10000);
    // The staged page-1 representation was never committed: both pages still
    // revalidate against the original validator.
    expect(third.coverage).toBe("complete");
    expect(third.metadata.map((m) => m.status)).toEqual([304, 304]);
    expect(seen).toEqual([undefined, undefined, lm, lm, lm, lm]);
    expect(seen).not.toContain(changedLm);
  }).pipe(
    Effect.provide(
      fixture((request, url) => {
        seen.push(request.headers["if-modified-since"]);
        calls++;
        const failed = calls === 4;
        const changed = calls === 3;
        const lastModified = changed ? changedLm : lm;
        const conditional = request.headers["if-modified-since"] === lastModified;

        const body =
          calls === 1
            ? page([record()], nextUrl(url))
            : calls === 3
              ? page([record({ departure_time: "2026-09-07T00:09:00-04:00" })], nextUrl(url))
              : page([record()]);

        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            failed
              ? new Response(JSON.stringify({ errors: [{ code: "unavailable" }] }), {
                  status: 503,
                })
              : conditional
                ? new Response(null, { status: 304, headers: { "last-modified": lastModified } })
                : new Response(JSON.stringify(body), {
                    status: 200,
                    headers: { "last-modified": lastModified },
                  }),
          ),
        );
      }),
    ),
  );
});
