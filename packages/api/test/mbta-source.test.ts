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

const key = "synthetic-mbta-secret";
// Source-backed serializer shapes, not recorded live fixtures. See the adjacent evidence note.
const record = (
  attributes: Record<string, unknown> = {},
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
const page = (data: unknown[] = [], next: string | null = null) => ({
  data,
  links: { first: "ignored", last: "ignored", prev: null, next },
});
const response = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });
type Transport = Parameters<typeof HttpClient.make>[0];
const fixture = (transport: Transport, config: unknown = { MBTA_API_KEY: key }) =>
  MbtaSource.layer.pipe(
    Layer.provide(Layer.succeed(HttpClient.HttpClient, HttpClient.make(transport))),
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(config))),
  );
const serve = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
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
