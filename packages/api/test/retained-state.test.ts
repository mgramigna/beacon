import { expect, it } from "@effect/vitest";
import { ConfigProvider, Effect, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import {
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
  HttpServer,
} from "effect/unstable/http";
import { HttpApiMiddleware, HttpApiTest } from "effect/unstable/httpapi";
import { DeviceAuth } from "../src/auth.ts";
import { IdentityEvidence, type Resolution } from "../src/identity-evidence.ts";
import { MbtaSource, type ServiceDay } from "../src/mbta-source.ts";
import { ScheduledOutcomes } from "../src/scheduled-outcomes.ts";
import { SnapshotApi, SnapshotHandlersLive } from "../src/http.ts";
import { SnapshotApplication } from "../src/snapshot.ts";

const key = "0123456789abcdef".repeat(4);
const referenceAt = Date.parse("2030-01-15T12:00:00Z") / 1000;
const today = "2030-01-15" as ServiceDay;
const config = ConfigProvider.layer(
  ConfigProvider.fromUnknown({ DEVICE_KEY: key, MBTA_API_KEY: "synthetic-mbta-key" }),
);
const auth = DeviceAuth.layer.pipe(Layer.provide(config));
type Transport = Parameters<typeof HttpClient.make>[0];
const page = (data: unknown[] = [], next: string | null = null) => ({ data, links: { next } });
const reply = (request: Parameters<Transport>[0], body: unknown = page(), status = 200) =>
  Effect.succeed(
    HttpClientResponse.fromWeb(request, new Response(JSON.stringify(body), { status })),
  );

function record(
  url: URL,
  trip: string,
  at: number,
  attributes: Record<string, unknown> = {},
): unknown {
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

interface Prediction {
  readonly trip: string;
  readonly at: number;
  readonly attributes?: Record<string, unknown>;
}
interface Schedule {
  readonly trip: string;
  readonly at: number;
  readonly day?: ServiceDay;
  readonly attributes?: Record<string, unknown>;
}

/** ENGINE-SCENARIO ONLY: the resolution map supplies explicit dated proof that
 * the real public V3 prediction payload cannot furnish. */
const datedEvidence = (days: Readonly<Record<string, ServiceDay>>) =>
  IdentityEvidence.synthetic((fact): Resolution => {
    const day = fact.identity.trip === null ? undefined : days[fact.identity.trip];
    return day === undefined
      ? { _tag: "Unresolved", reason: "missing" }
      : { _tag: "Resolved", serviceDay: day };
  });

const outcomes = (transport: Transport, evidence = datedEvidence({ "trip-65": today })) =>
  ScheduledOutcomes.layer.pipe(
    Layer.provide(MbtaSource.layer),
    Layer.provide(Layer.succeed(HttpClient.HttpClient, HttpClient.make(transport))),
    Layer.provide(evidence),
    Layer.provide(config),
  );

const client = (transport: Transport, evidence?: Layer.Layer<IdentityEvidence.Service>) =>
  HttpApiTest.groups(SnapshotApi, ["snapshot"]).pipe(
    Effect.provide([
      SnapshotHandlersLive.pipe(
        Layer.provide(SnapshotApplication.layer),
        Layer.provide(outcomes(transport, evidence)),
        Layer.provide(auth),
      ),
      auth,
      HttpServer.layerServices,
      HttpApiMiddleware.layerClient(DeviceAuth.Service, ({ request, next }) =>
        next(HttpClientRequest.setHeader(request, "authorization", `Bearer ${key}`)),
      ),
    ]),
  );

interface AttemptOverride {
  readonly records?: ReadonlyArray<Prediction>;
  readonly status?: number;
}
/** Static predictions/schedules; repeated prediction lookups may be overridden
 * or failed per attempt number (1 = cold, 2+ = refresh). */
const transportFor = (
  predictions: ReadonlyArray<Prediction>,
  schedules: ReadonlyArray<Schedule> | ((url: URL) => ReadonlyArray<Schedule>),
  onPredictionAttempt?: (attempt: number) => AttemptOverride,
): Transport => {
  const attempts = new Map<string, number>();
  return (request, url) => {
    const scope = `${url.searchParams.get("filter[stop]")}|${
      url.pathname === "/predictions" ? "p" : `d:${url.searchParams.get("filter[date]")}`
    }`;
    const attempt = (attempts.get(scope) ?? 0) + 1;
    attempts.set(scope, attempt);
    if (url.pathname === "/predictions") {
      const override = onPredictionAttempt?.(attempt) ?? {};
      const status = override.status ?? 200;
      if (status !== 200) return reply(request, page(), status);
      const list = override.records ?? predictions;
      return reply(request, page(list.map((p) => record(url, p.trip, p.at, p.attributes))));
    }
    const day = url.searchParams.get("filter[date]");
    const list = typeof schedules === "function" ? schedules(url) : schedules;
    return reply(
      request,
      page(
        list
          .filter((s) => (s.day ?? today) === day)
          .map((s) => record(url, s.trip, s.at, s.attributes)),
      ),
    );
  };
};

it.effect("warm-cache reuse: a second immediate request performs no upstream work", () =>
  Effect.gen(function* () {
    let count = 0;
    const transport: Transport = (request, url) => {
      count++;
      void url;
      return reply(
        request,
        page(
          url.pathname === "/predictions"
            ? [record(url, "trip-65", referenceAt + 300)]
            : [record(url, "trip-65", referenceAt + 300)],
        ),
      );
    };
    yield* TestClock.setTime(referenceAt * 1000);
    const api = yield* client(transport);
    const first = yield* api.snapshot.get();
    expect(count).toBe(12);
    const second = yield* api.snapshot.get();
    expect(count).toBe(12);
    expect(second).toEqual(first);
    expect(second.services["65_inbound"].departures[0]?.source).toBe("predicted");
  }),
);

it.effect("predictions refresh at 30 seconds; timetables only at one hour", () =>
  Effect.gen(function* () {
    let predictions = 0;
    let schedules = 0;
    const transport: Transport = (request, url) => {
      if (url.pathname === "/predictions") predictions++;
      else schedules++;
      return reply(
        request,
        page(
          url.pathname === "/predictions"
            ? [record(url, "trip-65", referenceAt + 300)]
            : [record(url, "trip-65", referenceAt + 300)],
        ),
      );
    };
    yield* TestClock.setTime(referenceAt * 1000);
    const api = yield* client(transport);
    yield* api.snapshot.get();
    const coldPredictions = predictions;
    const coldSchedules = schedules;
    yield* TestClock.adjust(29_999);
    yield* api.snapshot.get();
    expect(predictions).toBe(coldPredictions);
    expect(schedules).toBe(coldSchedules);
    yield* TestClock.adjust(1);
    yield* api.snapshot.get();
    expect(predictions).toBe(coldPredictions + 3);
    expect(schedules).toBe(coldSchedules);
    // Well past one hour: the next request refreshes timetables too.
    yield* TestClock.adjust(3600_000);
    yield* api.snapshot.get();
    expect(schedules).toBe(coldSchedules + 9);
  }),
);

it.effect("refresh failure retains eligible predictions as stale without renewing validation", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(referenceAt * 1000);
    const api = yield* client(
      transportFor(
        [{ trip: "trip-65", at: referenceAt + 300 }],
        [{ trip: "trip-65", at: referenceAt + 300 }],
        (attempt) => (attempt >= 2 ? { status: 503 } : {}),
      ),
    );
    const first = yield* api.snapshot.get();
    expect(first.services["65_inbound"].departures[0]?.validatedAt).toBe(referenceAt);
    yield* TestClock.adjust(30_000);
    const stale = yield* api.snapshot.get();
    const departure = stale.services["65_inbound"].departures[0];
    expect(departure?.validatedAt).toBe(referenceAt);
    expect(departure?.validUntil).toBe(referenceAt + 120);
    expect(departure?.flags).toContain("stale");
    expect(stale.services["65_inbound"].reasons).toContain("stale");
    expect(stale.services["65_inbound"].state).toBe("available");
    // Strict expiry: still eligible one second before, gone at exactly 120.
    yield* TestClock.adjust(89_000);
    const before = yield* api.snapshot.get();
    expect(before.services["65_inbound"].departures[0]?.departureAt).toBe(referenceAt + 300);
    yield* TestClock.adjust(1000);
    const expired = yield* api.snapshot.get();
    // Predictions expired despite retained data; the eligible schedule remains.
    expect(expired.services["65_inbound"].departures.map((d) => d.source)).toEqual(["scheduled"]);
    expect(expired.services["65_inbound"].reasons).toContain("lookup_failed");
    expect(expired.services["65_inbound"].reasons).not.toContain("stale");
  }),
);

it.effect("a complete empty prediction generation replaces prior source data", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(referenceAt * 1000);
    const api = yield* client(
      transportFor(
        [{ trip: "trip-65", at: referenceAt + 300 }],
        [{ trip: "trip-65", at: referenceAt + 300 }],
        (attempt) => (attempt === 2 ? { records: [] } : {}),
      ),
    );
    yield* TestClock.setTime(referenceAt * 1000);
    const first = yield* api.snapshot.get();
    expect(first.services["65_inbound"].departures[0]?.source).toBe("predicted");
    yield* TestClock.adjust(30_000);
    const emptied = yield* api.snapshot.get();
    expect(emptied.services["65_inbound"].departures.map((d) => d.source)).toEqual(["scheduled"]);
    expect(emptied.services["65_inbound"].reasons).toContain("scheduled");
    // A later successful response restores the positive prediction.
    yield* TestClock.adjust(30_000);
    const restored = yield* api.snapshot.get();
    expect(restored.services["65_inbound"].departures[0]?.source).toBe("predicted");
    expect(restored.services["65_inbound"].departures[0]?.validatedAt).toBe(referenceAt + 60);
  }),
);

it.effect("identified CANCELLED exclusions persist across omission and reinstate on positive", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(referenceAt * 1000);
    const api = yield* client(
      transportFor(
        [
          {
            trip: "trip-65",
            at: referenceAt + 300,
            attributes: { schedule_relationship: "CANCELLED" },
          },
        ],
        [{ trip: "trip-65", at: referenceAt + 300 }],
        (attempt) =>
          attempt === 2
            ? { records: [] }
            : attempt === 3
              ? {
                  records: [{ trip: "trip-65", at: referenceAt + 300 }],
                }
              : {},
      ),
    );
    const cancelled = yield* api.snapshot.get();
    expect(cancelled.services["65_inbound"].departures).toEqual([]);
    expect(cancelled.services["65_inbound"].state).toBe("empty");
    // Later omission must not resurrect the excluded event's schedule.
    yield* TestClock.adjust(30_000);
    const omitted = yield* api.snapshot.get();
    expect(omitted.services["65_inbound"].departures).toEqual([]);
    expect(omitted.services["65_inbound"].state).toBe("empty");
    // Only an eligible explicit positive reinstates the event.
    yield* TestClock.adjust(30_000);
    const reinstated = yield* api.snapshot.get();
    expect(reinstated.services["65_inbound"].departures[0]?.source).toBe("predicted");
  }),
);

it.effect("retained cancellation survives prediction expiry without scheduling resurrection", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(referenceAt * 1000);
    const api = yield* client(
      transportFor(
        [
          {
            trip: "trip-65",
            at: referenceAt + 300,
            attributes: { schedule_relationship: "CANCELLED" },
          },
        ],
        [{ trip: "trip-65", at: referenceAt + 300 }],
        (attempt) => (attempt >= 2 ? { status: 503 } : {}),
      ),
    );
    const cancelled = yield* api.snapshot.get();
    expect(cancelled.services["65_inbound"].departures).toEqual([]);
    yield* TestClock.adjust(121_000);
    const expired = yield* api.snapshot.get();
    // Predictions expired and refreshed, but the retained exclusion stands.
    expect(expired.services["65_inbound"].departures).toEqual([]);
    expect(expired.services["65_inbound"].reasons).toContain("lookup_failed");
  }),
);

it.effect("partial negative evidence adds an exclusion; partial positive cannot reinstate", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(referenceAt * 1000);
    const seeded = new Set<string>();
    const api = yield* client(
      // Cold pagination failure whose first page carries resolvable negative
      // evidence plus an (unusable) partial positive fact.
      (request, url) => {
        const scope = url.searchParams.get("filter[stop]")!;
        if (url.pathname !== "/predictions") {
          return reply(
            request,
            page(
              url.searchParams.get("filter[date]") === today
                ? [record(url, "trip-65", referenceAt + 300)]
                : [],
            ),
          );
        }
        if (!seeded.has(scope)) {
          seeded.add(scope);
          const next = new URL(url);
          next.searchParams.set("page[offset]", "500");
          return reply(
            request,
            page(
              [
                {
                  trip: "trip-65",
                  at: referenceAt + 300,
                  attributes: { schedule_relationship: "CANCELLED" },
                },
                { trip: "trip-65", at: referenceAt + 900 },
              ].map((p) => record(url, p.trip, p.at, p.attributes)),
              next.href,
            ),
          );
        }
        return reply(request, {}, 503);
      },
    );
    const partial = yield* api.snapshot.get();
    // Negative evidence suppressed the matching schedule; the partial positive
    // neither became a departure nor reinstated anything.
    expect(partial.services["65_inbound"].departures).toEqual([]);
    expect(partial.services["65_inbound"].reasons).toContain("lookup_failed");
    yield* TestClock.adjust(30_000);
    const next = yield* api.snapshot.get();
    expect(next.services["65_inbound"].departures).toEqual([]);
  }),
);

for (const status of ["CANCELLED", "SKIPPED"]) {
  it.effect(`partial ${status} beats a warm positive and persists until a fresh positive`, () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(referenceAt * 1000);
      let phase: "positive" | "partial" | "failed" | "empty" = "positive";
      const api = yield* client((request, url) => {
        if (url.pathname !== "/predictions")
          return reply(
            request,
            page(
              url.searchParams.get("filter[date]") === today
                ? [record(url, "trip-65", referenceAt + 600)]
                : [],
            ),
          );
        if (phase === "failed" || url.searchParams.get("page[offset]") === "500")
          return reply(request, page(), 503);
        if (phase === "empty") return reply(request, page());
        if (phase === "positive")
          return reply(request, page([record(url, "trip-65", referenceAt + 300)]));
        const next = new URL(url);
        next.searchParams.set("page[offset]", "500");
        return reply(
          request,
          page(
            [
              record(url, "trip-65", referenceAt + 300, {
                schedule_relationship: status,
                departure_time: null,
                arrival_time: null,
              }),
              // Partial positives may neither escape nor reinstate the event.
              record(url, "trip-65", referenceAt + 900),
            ],
            next.href,
          ),
        );
      });
      const first = yield* api.snapshot.get();
      expect(first.services["65_inbound"].departures[0]?.source).toBe("predicted");
      phase = "partial";
      yield* TestClock.adjust("30 seconds");
      const partial = yield* api.snapshot.get();
      expect(partial.services["65_inbound"].departures).toEqual([]);
      // A later failure discards the partial traversal, but the still-eligible
      // old positive is not new evidence and cannot undo the exclusion.
      phase = "failed";
      yield* TestClock.adjust("30 seconds");
      const failed = yield* api.snapshot.get();
      expect(failed.services["65_inbound"].departures).toEqual([]);
      phase = "empty";
      yield* TestClock.adjust("30 seconds");
      const empty = yield* api.snapshot.get();
      expect(empty.services["65_inbound"].departures).toEqual([]);
      phase = "positive";
      yield* TestClock.adjust("30 seconds");
      const reinstated = yield* api.snapshot.get();
      expect(
        reinstated.services["65_inbound"].departures.map((d) => [d.departureAt, d.source]),
      ).toEqual([[referenceAt + 300, "predicted"]]);
    }),
  );
}

it.effect("partial positive evidence from an incomplete traversal cannot reinstate", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(referenceAt * 1000);
    const cold = new Set<string>();
    const api = yield* client((request, url) => {
      const stop = url.searchParams.get("filter[stop]");
      if (url.pathname !== "/predictions") {
        return reply(
          request,
          page(
            url.searchParams.get("filter[date]") === today
              ? [record(url, "trip-65", referenceAt + 300)]
              : [],
          ),
        );
      }
      if (url.searchParams.get("page[offset]") === "500") {
        // The second page fails, so page one's positive fact stays partial.
        return reply(request, page(), 503);
      }
      const next = new URL(url);
      next.searchParams.set("page[offset]", "500");
      if (!cold.has(stop!)) {
        cold.add(stop!);
        return reply(
          request,
          page(
            [
              {
                trip: "trip-65",
                at: referenceAt + 300,
                attributes: { schedule_relationship: "CANCELLED" },
              },
            ].map((p) => record(url, p.trip, p.at, p.attributes)),
          ),
        );
      }
      return reply(
        request,
        page(
          [{ trip: "trip-65", at: referenceAt + 900 }].map((p) => record(url, p.trip, p.at)),
          next.href,
        ),
      );
    });
    const cancelled = yield* api.snapshot.get();
    expect(cancelled.services["65_inbound"].departures).toEqual([]);
    yield* TestClock.adjust(30_000);
    const after = yield* api.snapshot.get();
    // The refresh's partial positive never escaped: the retained exclusion stands.
    expect(after.services["65_inbound"].departures).toEqual([]);
  }),
);

it.effect("past-prediction protection survives expiry, omission and successful emptiness", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(referenceAt * 1000);
    const api = yield* client(
      transportFor(
        [{ trip: "trip-65", at: referenceAt - 10 }],
        [{ trip: "trip-65", at: referenceAt + 300 }],
        (attempt) => (attempt === 2 ? { records: [] } : {}),
      ),
    );
    const past = yield* api.snapshot.get();
    expect(past.services["65_inbound"].departures).toEqual([]);
    expect(past.services["65_inbound"].state).toBe("empty");
    // After prediction expiry, the later timetable time must not resurrect.
    yield* TestClock.adjust(121_000);
    const after = yield* api.snapshot.get();
    expect(after.services["65_inbound"].departures).toEqual([]);
  }),
);

it.effect("a departure that passes between requests stays protected", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(referenceAt * 1000);
    const api = yield* client(
      transportFor(
        [{ trip: "trip-65", at: referenceAt + 5 }],
        [{ trip: "trip-65", at: referenceAt + 300 }],
        (attempt) => (attempt >= 2 ? { records: [] } : {}),
      ),
    );
    const first = yield* api.snapshot.get();
    expect(first.services["65_inbound"].departures.map((d) => d.departureAt)).toEqual([
      referenceAt + 5,
    ]);
    // The prediction passes and is omitted immediately on the next refresh.
    // Replacing that generation must not discard established departure evidence.
    yield* TestClock.adjust(30_000);
    const passed = yield* api.snapshot.get();
    expect(passed.services["65_inbound"].departures).toEqual([]);
    // And a later omission must not resurrect it either.
    yield* TestClock.adjust(30_000);
    const omitted = yield* api.snapshot.get();
    expect(omitted.services["65_inbound"].departures).toEqual([]);
  }),
);

it.effect(
  "an expired future prediction permits fallback but protects once its departure passes",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(referenceAt * 1000);
      const api = yield* client(
        transportFor(
          [{ trip: "trip-65", at: referenceAt + 300 }],
          [{ trip: "trip-65", at: referenceAt + 600 }],
          (attempt) => (attempt === 2 ? { status: 503 } : attempt >= 3 ? { records: [] } : {}),
        ),
      );
      yield* api.snapshot.get();
      yield* TestClock.adjust("121 seconds");
      const expired = yield* api.snapshot.get();
      expect(
        expired.services["65_inbound"].departures.map((d) => [d.departureAt, d.source]),
      ).toEqual([[referenceAt + 600, "scheduled"]]);
      yield* TestClock.adjust("180 seconds");
      const passed = yield* api.snapshot.get();
      expect(passed.services["65_inbound"].departures).toEqual([]);
    }),
);

it.effect("past protection covers a known later timetable beyond the prediction's horizon", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(referenceAt * 1000);
    const api = yield* client(
      transportFor(
        [{ trip: "trip-65", at: referenceAt + 5 }],
        [{ trip: "trip-65", at: referenceAt + 7200 }],
        (attempt) => (attempt >= 2 ? { records: [] } : {}),
      ),
    );
    yield* api.snapshot.get();
    yield* TestClock.adjust("5406 seconds");
    const after = yield* api.snapshot.get();
    expect(after.services["65_inbound"].departures).toEqual([]);
  }),
);

it.effect("late timetable recovery cannot resurrect a departure forgotten during an outage", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(referenceAt * 1000);
    let initial = true;
    let timetableRecovered = false;
    const api = yield* client((request, url) => {
      if (url.pathname === "/predictions")
        return reply(request, page(initial ? [record(url, "trip-65", referenceAt + 5)] : []));
      if (!timetableRecovered) return reply(request, page(), 503);
      return reply(
        request,
        page(
          url.searchParams.get("filter[date]") === today
            ? [record(url, "trip-65", referenceAt + 7200)]
            : [],
        ),
      );
    });
    const first = yield* api.snapshot.get();
    expect(first.services["65_inbound"].departures[0]?.source).toBe("predicted");
    initial = false;
    yield* TestClock.adjust("5406 seconds");
    const outage = yield* api.snapshot.get();
    expect(outage.services["65_inbound"].departures).toEqual([]);
    timetableRecovered = true;
    yield* TestClock.adjust("30 seconds");
    const recovered = yield* api.snapshot.get();
    expect(recovered.services["65_inbound"].departures).toEqual([]);
  }),
);

it.effect("a newer eligible prediction replaces the old departure's protection", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(referenceAt * 1000);
    const api = yield* client(
      transportFor(
        [{ trip: "trip-65", at: referenceAt + 5 }],
        [{ trip: "trip-65", at: referenceAt + 600 }],
        (attempt) =>
          attempt === 2
            ? { records: [{ trip: "trip-65", at: referenceAt + 300 }] }
            : attempt >= 3
              ? { records: [] }
              : {},
      ),
    );
    yield* api.snapshot.get();
    yield* TestClock.adjust("30 seconds");
    const updated = yield* api.snapshot.get();
    expect(updated.services["65_inbound"].departures.map((d) => d.departureAt)).toEqual([
      referenceAt + 300,
    ]);
    yield* TestClock.adjust("30 seconds");
    const omitted = yield* api.snapshot.get();
    expect(omitted.services["65_inbound"].departures.map((d) => d.source)).toEqual(["scheduled"]);
    yield* TestClock.adjust("241 seconds");
    const passed = yield* api.snapshot.get();
    expect(passed.services["65_inbound"].departures).toEqual([]);
  }),
);

it.effect("transient uncertainty exclusions do not persist across responses", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(referenceAt * 1000);
    const api = yield* client(
      transportFor(
        [{ trip: "trip-65", at: referenceAt + 300, attributes: { departure_uncertainty: 302 } }],
        [{ trip: "trip-65", at: referenceAt + 300 }],
        (attempt) => (attempt === 2 ? { records: [] } : {}),
      ),
    );
    const first = yield* api.snapshot.get();
    expect(first.services["65_inbound"].departures).toEqual([]);
    expect(first.services["65_inbound"].state).toBe("empty");
    yield* TestClock.adjust(30_000);
    const second = yield* api.snapshot.get();
    expect(second.services["65_inbound"].departures.map((d) => d.source)).toEqual(["scheduled"]);
  }),
);

it.effect("supported-date cleanup drops obsolete state and late results cannot repopulate", () =>
  Effect.gen(function* () {
    const before = Date.parse("2030-01-15T04:59:58Z") / 1000;
    // Three seconds later Boston has crossed midnight: the supported set moves
    // from [01-13, 01-14, 01-15] to [01-14, 01-15, 01-16].
    const after = before + 3;
    const fetchedDays: string[] = [];
    yield* TestClock.setTime(before * 1000);
    const api = yield* client((request, url) =>
      Effect.gen(function* () {
        const day = url.searchParams.get("filter[date]");
        if (url.pathname === "/schedules") fetchedDays.push(day!);
        // The yesterday lookup completes only after the clock crossed midnight,
        // so its generation must be discarded by supported-date cleanup.
        if (day === "2030-01-13") yield* TestClock.setTime(after * 1000);
        return yield* reply(
          request,
          page(day === "2030-01-13" ? [record(url, "trip-65", referenceAt + 300)] : []),
        );
      }),
    );
    const crossed = yield* api.snapshot.get();
    // eslint-disable-next-line no-console
    expect(crossed.clock.referenceAt).toBe(after);
    // Final date coverage uses the final reference instant: yesterday is no
    // longer supported, so its late generation must not have been retained.
    yield* TestClock.adjust(29_999);
    yield* api.snapshot.get();
    yield* TestClock.adjust(1);
    yield* api.snapshot.get();
    // Exactly the cold fetches: the late completion was discarded and no later
    // request refetched the obsolete day.
    expect(fetchedDays.filter((day) => day === "2030-01-13")).toHaveLength(3);
    // ...and the crossing request's own selection ignored the late generation.
    expect(crossed.services["65_inbound"].departures.some((d) => d.source === "scheduled")).toBe(
      false,
    );
  }),
);

it.effect("suppression is lost across separate instances", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(referenceAt * 1000);
    const cancelled = [
      {
        trip: "trip-65",
        at: referenceAt + 300,
        attributes: { schedule_relationship: "CANCELLED" } as Record<string, unknown>,
      },
    ];
    const schedule = [{ trip: "trip-65", at: referenceAt + 300 }];
    const first = yield* client(transportFor(cancelled, schedule));
    const a = yield* first.snapshot.get();
    expect(a.services["65_inbound"].departures).toEqual([]);
    const second = yield* client(transportFor([], schedule));
    const b = yield* second.snapshot.get();
    expect(b.services["65_inbound"].departures.map((d) => d.source)).toEqual(["scheduled"]);
  }),
);

it.effect("overlapping requests coalesce a due refresh without duplicating upstream work", () =>
  Effect.gen(function* () {
    let predictions = 0;
    const transport: Transport = (request, url) => {
      if (url.pathname === "/predictions") predictions++;
      return reply(
        request,
        page(
          url.pathname === "/predictions"
            ? [record(url, "trip-65", referenceAt + 300)]
            : [record(url, "trip-65", referenceAt + 300)],
        ),
      );
    };
    yield* TestClock.setTime(referenceAt * 1000);
    const api = yield* client(transport);
    yield* api.snapshot.get();
    const cold = predictions;
    yield* TestClock.adjust(30_000);
    // Two concurrent requests race the due prediction refresh; the per-scope
    // lock rechecks due-ness so only one traversal per scope runs.
    const fibers = yield* Effect.all([
      Effect.forkChild(api.snapshot.get()),
      Effect.forkChild(api.snapshot.get()),
    ]);
    const [a, b] = yield* Effect.all([Fiber.join(fibers[0]), Fiber.join(fibers[1])]);
    expect(predictions).toBe(cold + 3);
    expect(a).toEqual(b);
  }),
);
