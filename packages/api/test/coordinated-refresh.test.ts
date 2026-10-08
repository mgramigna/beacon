import type { JsonObject, JsonWire } from "./helpers/json-wire.ts";
import { expect, it } from "@effect/vitest";
import { Clock, Deferred, Effect, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import { HttpClient, HttpClientResponse } from "effect/unstable/http";
import { ConfigProvider } from "effect";
import { IdentityEvidence, type Resolution } from "../src/identity-evidence.ts";
import { MbtaSource, ServiceDay } from "../src/mbta-source.ts";
import { NormalizedOutcomes } from "../src/normalized-outcomes.ts";
import { ScheduledOutcomes, TransitDiagnostics } from "../src/scheduled-outcomes.ts";
import { SnapshotUnavailable } from "../src/schema.ts";
import type { ServiceOutcomes } from "../src/schema.ts";

const key = "0123456789abcdef".repeat(4);

const referenceAt = Date.parse("2030-01-15T12:00:00Z") / 1000;

const today = ServiceDay.make("2030-01-15");

const config = ConfigProvider.layer(
  ConfigProvider.fromUnknown({ DEVICE_KEY: key, MBTA_API_KEY: "synthetic-mbta-key" }),
);

type Transport = Parameters<typeof HttpClient.make>[0];

const page = (data: JsonWire[] = [], next: string | null = null) => ({ data, links: { next } });

const datedEvidence = (days: Readonly<Record<string, ServiceDay>>) =>
  IdentityEvidence.synthetic((fact): Resolution => {
    const day = fact.identity.trip === null ? undefined : days[fact.identity.trip];

    return day === undefined
      ? { _tag: "Unresolved", reason: "missing" }
      : { _tag: "Resolved", serviceDay: day };
  });

const evidence = datedEvidence({ "trip-65": today, "trip-gb": today });

const record = (url: URL, trip: string, at: number, attributes: JsonObject = {}) => ({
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
});

interface AttemptBehavior {
  readonly status?: number;
  readonly headers?: Record<string, string>;
  readonly delayMs?: number;
  /** Transport waits on this gate before responding (after onStart). */
  readonly gate?: Deferred.Deferred<void>;
  /** Succeeded once this request has started. */
  readonly onStart?: Deferred.Deferred<void>;
  /** Stamp this Last-Modified on a successful page and revalidate against it. */
  readonly lastModified?: string;
  /** Serve changed content for this attempt: always a fresh 200. */
  readonly changed?: boolean;
  /** Shift the served departure time so changed content is observable. */
  readonly variant?: number;
  /** Include a next-page link to page[offset] + 500 on this response. */
  readonly next?: boolean;
}

interface Bed {
  readonly transport: Transport;
  /** Upstream HTTP calls per scope key (predictions:<stop>, schedule:<stop>:<day>). */
  readonly count: (scope: string) => number;
  readonly total: () => number;
  readonly maxInFlight: () => number;
  /** Requests that carried If-Modified-Since, and the validators they carried. */
  readonly conditionalCount: () => number;
  readonly conditionalValues: () => ReadonlyArray<string>;
}

/** Deterministic test transport: per-scope, per-attempt behavior; sleeps and
 * gates run on the TestClock; in-flight concurrency is tracked exactly. */
const testbed = (behavior?: (scope: string, attempt: number) => AttemptBehavior): Bed => {
  const counts = new Map<string, number>();
  let inFlight = 0;
  let maxSeen = 0;
  let conditionalSeen = 0;
  const conditionalSeenValues: string[] = [];

  const transport: Transport = (request, url) =>
    Effect.gen(function* () {
      inFlight++;
      maxSeen = Math.max(maxSeen, inFlight);
      const kind = url.pathname === "/predictions" ? "predictions" : "schedule";

      const scope =
        kind === "predictions"
          ? `predictions:${url.searchParams.get("filter[stop]")}`
          : `schedule:${url.searchParams.get("filter[stop]")}:${url.searchParams.get("filter[date]")}`;

      const attempt = (counts.get(scope) ?? 0) + 1;
      counts.set(scope, attempt);
      const plan = behavior?.(scope, attempt) ?? {};
      const since = request.headers["if-modified-since"];

      if (since !== undefined) {
        conditionalSeen++;
        conditionalSeenValues.push(since);
      }

      if (plan.onStart !== undefined) yield* Deferred.succeed(plan.onStart, undefined);

      if (plan.gate !== undefined) yield* Deferred.await(plan.gate);

      if (plan.delayMs !== undefined) yield* Effect.sleep(plan.delayMs);
      const at = referenceAt + 300 + (plan.variant ?? 0) * 60;

      const records =
        kind === "predictions"
          ? [
              record(
                url,
                url.searchParams.get("filter[stop]") === "1272" ? "trip-65" : "trip-gb",
                at,
              ),
            ]
          : [
              record(
                url,
                url.searchParams.get("filter[stop]") === "1272" ? "trip-65" : "trip-gb",
                at,
              ),
            ];

      const offset = Number(url.searchParams.get("page[offset]") ?? "0");

      const next = () => {
        const linked = new URL(url);
        linked.searchParams.set("page[offset]", String(offset + 500));

        return linked.href;
      };

      const body = JSON.stringify(page(records, plan.next === true ? next() : null));
      const headers = new Headers(plan.headers);

      if (plan.lastModified !== undefined) headers.set("last-modified", plan.lastModified);

      if (plan.status !== undefined)
        return HttpClientResponse.fromWeb(
          request,
          new Response(plan.status === 304 ? null : body, { status: plan.status, headers }),
        );

      // Conditional serving: an unmodified representation with the exact cached
      // validator revalidates as 304; changed content is always a fresh 200.
      if (plan.lastModified !== undefined && plan.changed !== true && since === plan.lastModified)
        return HttpClientResponse.fromWeb(request, new Response(null, { status: 304, headers }));

      return HttpClientResponse.fromWeb(request, new Response(body, { status: 200, headers }));
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          inFlight = Math.max(0, inFlight - 1);
        }),
      ),
    );

  return {
    transport,
    count: (scope) => counts.get(scope) ?? 0,
    total: () => [...counts.values()].reduce((a, b) => a + b, 0),
    maxInFlight: () => maxSeen,
    conditionalCount: () => conditionalSeen,
    conditionalValues: () => conditionalSeenValues,
  };
};

/** Drive forked request fibers on the TestClock until every gate completes. */
const drive = (
  done: ReadonlyArray<Deferred.Deferred<ServiceOutcomes, SnapshotUnavailable>>,
  stepMs = 100,
) =>
  Effect.gen(function* () {
    for (;;) {
      const states = yield* Effect.all(done.map(Deferred.isDone));

      if (states.every((state) => state)) return;
      yield* TestClock.adjust(stepMs);
    }
  });

const snapshotFiber = (get: () => Effect.Effect<ServiceOutcomes, SnapshotUnavailable>) =>
  Effect.gen(function* () {
    const done = yield* Deferred.make<ServiceOutcomes, SnapshotUnavailable>();

    const fiber = yield* Effect.forkChild(
      Effect.gen(function* () {
        const snapshot = yield* get();
        yield* Deferred.succeed(done, snapshot);
      }),
    );

    return { fiber, done };
  });

const outcomesLayer = (bed: Bed) =>
  ScheduledOutcomes.layer.pipe(
    Layer.provide(MbtaSource.layer),
    Layer.provide(Layer.succeed(HttpClient.HttpClient, HttpClient.make(bed.transport))),
    Layer.provide(evidence),
    Layer.provide(config),
  );

/** Direct access to the shared outcomes engine plus its diagnostics ring. */
const engine = (bed: Bed) =>
  Effect.gen(function* () {
    const service = yield* NormalizedOutcomes.Service;
    const diagnostics = yield* TransitDiagnostics;

    return { service, diagnostics };
  }).pipe(Effect.provide(outcomesLayer(bed)));

it.effect("concurrent callers coalesce a cold refresh without duplicate upstream scopes", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(referenceAt * 1000);
    const firstStarted = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();

    const bed = testbed((scope, attempt) =>
      attempt === 1 && scope === "predictions:70120"
        ? { onStart: firstStarted, gate: release }
        : {},
    );

    const { service } = yield* engine(bed);
    const a = yield* snapshotFiber(() => prepareSelect(service));
    yield* Deferred.await(firstStarted);
    const b = yield* snapshotFiber(() => prepareSelect(service));
    const c = yield* snapshotFiber(() => prepareSelect(service));
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(a.fiber);
    yield* Fiber.join(b.fiber);
    yield* Fiber.join(c.fiber);
    // Each prediction scope refreshed exactly once despite three concurrent callers.
    expect(bed.count("predictions:70120")).toBe(1);
    expect(bed.count("predictions:70121")).toBe(1);
    expect(bed.count("predictions:1272")).toBe(1);
    expect(bed.count("schedule:70120:2030-01-15")).toBe(1);
  }),
);

it.effect(
  "a shared refresh never extends the existing deadline; joiners keep their own budget",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(referenceAt * 1000);
      const firstStarted = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();

      const bed = testbed((scope, attempt) =>
        attempt === 1 && scope === "predictions:70120"
          ? { onStart: firstStarted, gate: release }
          : {},
      );

      const { service } = yield* engine(bed);
      const a = yield* snapshotFiber(() => prepareSelect(service));
      yield* Deferred.await(firstStarted);
      // Participant B joins two seconds into A's shared refresh, well inside its
      // own five-second budget.
      yield* TestClock.adjust(2000);
      const b = yield* snapshotFiber(() => prepareSelect(service));
      yield* Deferred.succeed(release, undefined);
      yield* drive([a.done, b.done]);
      yield* Fiber.join(a.fiber);
      yield* Fiber.join(b.fiber);
      expect(bed.count("predictions:70120")).toBe(1);
    }),
);

it.effect("instance-wide upstream concurrency never exceeds three requests in flight", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(referenceAt * 1000);
    const bed = testbed(() => ({ delayMs: 100 }));
    const { service } = yield* engine(bed);
    const first = yield* snapshotFiber(() => prepareSelect(service));
    const second = yield* snapshotFiber(() => prepareSelect(service));
    yield* drive([first.done, second.done], 100);
    yield* Fiber.join(first.fiber);
    yield* Fiber.join(second.fiber);
    // Shared across callers, kinds and pages: one permit per serial-page lookup.
    expect(bed.maxInFlight()).toBe(3);
    // A cold refresh performs at most 12 lookups / 24 pages; coalescing keeps
    // two concurrent cold callers at one refresh per scope.
    expect(bed.total()).toBeLessThanOrEqual(24);
    expect(bed.count("predictions:70120")).toBe(1);
  }),
);

it.effect("cancelling one participant does not cancel work another needs", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(referenceAt * 1000);
    const firstStarted = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();

    const bed = testbed((scope, attempt) =>
      attempt === 1 && scope === "predictions:70120"
        ? { onStart: firstStarted, gate: release }
        : {},
    );

    const { service } = yield* engine(bed);
    const a = yield* snapshotFiber(() => prepareSelect(service));
    yield* Deferred.await(firstStarted);
    const b = yield* snapshotFiber(() => prepareSelect(service));
    // Cancel the first participant mid-refresh.
    yield* Fiber.interrupt(a.fiber);
    yield* Deferred.succeed(release, undefined);
    yield* drive([b.done]);
    yield* Fiber.join(b.fiber);
    // The surviving participant obtained a fresh generation.
    const prepared = yield* service.prepare();
    const outcomes = prepared.select(referenceAt);
    expect(outcomes.green_b_inbound.state).toBe("available");
    // No permit was leaked by the interrupted participant.
    const again = yield* snapshotFiber(() => prepareSelect(service));
    yield* drive([again.done]);
    yield* Fiber.join(again.fiber);
  }),
);

it.effect("once no participants remain, outstanding work stops and stays stopped", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(referenceAt * 1000);
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();

    const bed = testbed((scope, attempt) =>
      attempt === 1 && scope === "predictions:70120" ? { onStart: started, gate: release } : {},
    );

    const { service } = yield* engine(bed);
    const request = yield* snapshotFiber(() => prepareSelect(service));
    yield* Deferred.await(started);
    // Let the remaining cold-refresh scopes finish before measuring.
    yield* TestClock.adjust(1_000);
    const before = bed.total();
    yield* Fiber.interrupt(request.fiber);
    // Even far past every deadline, no further upstream work appears.
    yield* TestClock.adjust(60_000);
    expect(bed.total()).toBe(before);
  }),
);

it.effect("ordinary failure applies a 30-second cooldown to that scope only", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(referenceAt * 1000);

    const bed = testbed((scope, attempt) =>
      attempt === 1 && scope === "predictions:1272" ? { status: 503 } : {},
    );

    const { service } = yield* engine(bed);
    const prepared = yield* service.prepare();
    const first = prepared.select(referenceAt);
    yield* prepared.commit();
    expect(first["65_inbound"].state).toBe("available");
    expect(first["65_inbound"].reasons).toContain("realtime_unavailable");
    // During the cooldown no upstream work happens for any scope.
    const quiet = yield* service.prepare();
    quiet.select(referenceAt);
    yield* quiet.commit();
    expect(bed.total()).toBe(12);
    yield* TestClock.adjust(29_999);
    const still = yield* service.prepare();
    still.select(referenceAt);
    yield* still.commit();
    expect(bed.count("predictions:1272")).toBe(1);
    // One millisecond later the scope retries.
    yield* TestClock.adjust(1);
    const retried = yield* prepareSelect(service);
    expect(bed.count("predictions:1272")).toBe(2);
    expect(retried["65_inbound"].reasons).not.toContain("realtime_unavailable");
  }),
);

it.effect("queued work observes a cooldown applied while it waited", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(referenceAt * 1000);
    const firstStarted = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();

    const bed = testbed((scope, attempt) =>
      attempt === 1 && scope === "predictions:70120"
        ? { onStart: firstStarted, gate: release, status: 503 }
        : {},
    );

    const { service } = yield* engine(bed);
    const a = yield* snapshotFiber(() => prepareSelect(service));
    yield* Deferred.await(firstStarted);
    const b = yield* snapshotFiber(() => prepareSelect(service));
    yield* Deferred.succeed(release, undefined);
    yield* drive([a.done, b.done]);
    yield* Fiber.join(a.fiber);
    yield* Fiber.join(b.fiber);
    // B queued behind A's failing refresh and did not duplicate the upstream call.
    expect(bed.count("predictions:70120")).toBe(1);
  }),
);

it.effect("a 401 applies an instance-wide five-minute authentication cooldown", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(referenceAt * 1000);

    const bed = testbed((scope, attempt) =>
      attempt === 1 && scope === "predictions:70120"
        ? { status: 401, headers: { "x-api-key": "redacted" } }
        : {},
    );

    const { service } = yield* engine(bed);
    const prepared = yield* service.prepare();
    const first = prepared.select(referenceAt);
    yield* prepared.commit();
    // MBTA rejection maps through transit outcomes, not a device 401.
    expect(first.green_b_inbound.reasons).toContain("lookup_failed");
    // After the first request completes, the pause blocks every new upstream call.
    const afterFirst = bed.total();
    yield* TestClock.adjust(299_999);
    const during = yield* service.prepare();
    during.select(referenceAt);
    yield* during.commit();
    expect(bed.total()).toBe(afterFirst);
    yield* TestClock.adjust(1);
    const after = yield* service.prepare();
    after.select(referenceAt);
    yield* after.commit();
    expect(bed.total()).toBeGreaterThan(afterFirst);
  }),
);

it.effect("a 429 pauses all upstream requests until the later usable header value", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(referenceAt * 1000);
    const resetAt = referenceAt + 45;

    const bed = testbed((scope, attempt) =>
      attempt === 1 && scope === "predictions:1272"
        ? {
            status: 429,
            headers: { "retry-after": "90", "x-ratelimit-reset": String(resetAt) },
          }
        : {},
    );

    const { service } = yield* engine(bed);
    const prepared = yield* service.prepare();
    const first = prepared.select(referenceAt);
    yield* prepared.commit();
    expect(first["65_inbound"].reasons).toContain("realtime_unavailable");
    const afterFirst = bed.total();
    // The later usable value wins: 90s, not the 45s reset.
    yield* TestClock.adjust(89_999);
    const during = yield* service.prepare();
    during.select(referenceAt);
    yield* during.commit();
    expect(bed.total()).toBe(afterFirst);
    yield* TestClock.adjust(1);
    const after = yield* service.prepare();
    after.select(referenceAt);
    yield* after.commit();
    expect(bed.count("predictions:1272")).toBe(2);
  }),
);

it.effect("a 429 without usable headers falls back to a 60-second pause", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(referenceAt * 1000);

    const bed = testbed((scope, attempt) =>
      attempt === 1 && scope === "predictions:1272"
        ? { status: 429, headers: { "retry-after": "soon" } }
        : {},
    );

    const { service } = yield* engine(bed);
    const prepared = yield* service.prepare();
    prepared.select(referenceAt);
    yield* prepared.commit();
    const before = bed.total();
    yield* TestClock.adjust(59_999);
    const during = yield* service.prepare();
    during.select(referenceAt);
    yield* during.commit();
    expect(bed.total()).toBe(before);
    yield* TestClock.adjust(1);
    const after = yield* service.prepare();
    after.select(referenceAt);
    yield* after.commit();
    expect(bed.count("predictions:1272")).toBe(2);
  }),
);

it.effect("cooldowns do not renew validation; retained data expires on schedule", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(referenceAt * 1000);

    const bed = testbed((scope, attempt) =>
      attempt >= 2 && scope === "predictions:1272" ? { status: 503 } : {},
    );

    const { service } = yield* engine(bed);
    yield* prepareSelect(service);
    // Successive due refreshes fail; each applies a 30-second scope cooldown.
    yield* TestClock.adjust(30_000);
    yield* prepareSelect(service);
    yield* TestClock.adjust(30_000);
    yield* prepareSelect(service);
    yield* TestClock.adjust(30_000);
    const stale = yield* prepareSelect(service);
    expect(stale["65_inbound"].departures[0]?.validatedAt).toBe(referenceAt);
    expect(stale["65_inbound"].departures[0]?.flags).toContain("stale");
    // At 119s the scope is inside its newest cooldown: retained data, no call.
    yield* TestClock.adjust(29_000);
    const retained = yield* prepareSelect(service);
    expect(bed.count("predictions:1272")).toBe(4);
    expect(retained["65_inbound"].departures[0]?.validatedAt).toBe(referenceAt);
    // Exactly at 120s eligibility expires despite the cooldown state.
    yield* TestClock.adjust(1_000);
    const after = yield* prepareSelect(service);
    expect(bed.count("predictions:1272")).toBe(5);
    expect(after["65_inbound"].departures.length).toBeGreaterThan(0);
    expect(after["65_inbound"].departures.every((d) => d.source === "scheduled")).toBe(true);
  }),
);

it.effect("deadline preserves completed independent successes and the clock", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(referenceAt * 1000);
    const bed = testbed(() => ({ delayMs: 1300 }));
    const { service } = yield* engine(bed);
    const first = yield* snapshotFiber(() => prepareSelect(service));
    yield* drive([first.done], 250);
    const atDeadline = yield* Deferred.await(first.done);
    yield* Fiber.join(first.fiber);
    expect(bed.total()).toBe(12);
    // Predictions went first and completed; the last queued scopes hit the budget.
    expect(bed.count("predictions:70120")).toBe(1);
    expect(bed.count("schedule:70120:2030-01-16")).toBe(1);
    expect(atDeadline.green_b_inbound.departures.length).toBeGreaterThan(0);
    expect(atDeadline["65_inbound"].departures.length).toBeGreaterThan(0);
    expect(atDeadline.green_b_inbound.reasons).toContain("lookup_failed");
    // A later request retries the scopes whose traversals were interrupted at
    // the deadline, inside its own fresh five-second budget.
    const second = yield* snapshotFiber(() => prepareSelect(service));
    yield* drive([second.done], 250);
    yield* Fiber.join(second.fiber);
    expect(bed.total()).toBeGreaterThan(12);
  }),
);

it.effect("diagnostics are bounded and redacted with scope, status and cooldown detail", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(referenceAt * 1000);

    const bed = testbed((scope, attempt) =>
      attempt === 1 && scope === "predictions:1272"
        ? { status: 503, headers: { "x-api-key": key } }
        : {},
    );

    const { service, diagnostics } = yield* engine(bed);
    const prepared = yield* service.prepare();
    prepared.select(referenceAt);
    yield* prepared.commit();
    yield* TestClock.adjust(30_000);
    const retry = yield* service.prepare();
    retry.select(referenceAt);
    yield* retry.commit();
    const entries = yield* diagnostics.recent();
    expect(entries.length).toBeLessThanOrEqual(64);
    expect(entries.some((e) => e.scope === "predictions|65_inbound" && e.status === 503)).toBe(
      true,
    );
    expect(
      entries.some((e) => e.scope === "predictions|65_inbound" && e.outcome === "refresh"),
    ).toBe(true);
    const rendered = JSON.stringify(entries);
    expect(rendered).not.toContain(key);
    expect(rendered).not.toContain("synthetic-mbta-key");
    expect(rendered).not.toContain("trip-65");
  }),
);

/** prepare + select at the current TestClock instant; commit retention. */
const prepareSelect = (
  service: NormalizedOutcomes.Interface,
): Effect.Effect<ServiceOutcomes, SnapshotUnavailable> =>
  Effect.gen(function* () {
    const prepared = yield* service.prepare();
    const nowMs = yield* Clock.currentTimeMillis;
    const outcomes: ServiceOutcomes = prepared.select(Math.floor(nowMs / 1000));
    yield* prepared.commit();

    return outcomes;
  });

it.effect(
  "warm revalidation sends If-Modified-Since and renews the generation conservatively",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(referenceAt * 1000);
      const lm = "Wed, 15 Jan 2030 12:00:00 GMT";
      const bed = testbed(() => ({ lastModified: lm }));
      const { service } = yield* engine(bed);
      const cold = yield* prepareSelect(service);
      // Cold refreshes are unconditional: no cached representation exists yet.
      expect(bed.conditionalCount()).toBe(0);
      expect(cold.green_b_inbound.departures[0]?.validatedAt).toBe(referenceAt);
      yield* TestClock.adjust(30_000);
      const warm = yield* prepareSelect(service);
      // Each due scope revalidated exactly once with its cached validator.
      expect(bed.conditionalCount()).toBe(3);
      expect(bed.conditionalValues()).toEqual([lm, lm, lm]);
      expect(bed.count("predictions:70120")).toBe(2);
      expect(bed.count("predictions:70121")).toBe(2);
      expect(bed.count("predictions:1272")).toBe(2);
      // Timetable scopes are not due, so their cached pages are untouched.
      expect(bed.count("schedule:70120:2030-01-15")).toBe(1);
      expect(bed.total()).toBe(15);
      // Conservative validation instant: the revalidation traversal start, never
      // Last-Modified and never traversal completion.
      expect(warm.green_b_inbound.departures[0]?.validatedAt).toBe(referenceAt + 30);
      expect(warm.green_b_inbound.departures[0]?.validUntil).toBe(referenceAt + 150);
      expect(warm.green_b_inbound.departures[0]?.flags).not.toContain("stale");
      expect(warm.green_b_inbound.reasons).not.toContain("stale");
    }),
);

it.effect("changed pages return fresh 200s and replace the generation", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(referenceAt * 1000);

    const bed = testbed((scope, attempt) =>
      attempt === 1
        ? { lastModified: "Wed, 15 Jan 2030 12:00:00 GMT" }
        : {
            lastModified: "Wed, 15 Jan 2030 12:00:30 GMT",
            changed: true,
            variant: 1,
          },
    );

    const { service } = yield* engine(bed);
    const cold = yield* prepareSelect(service);
    expect(cold.green_b_inbound.departures[0]?.departureAt).toBe(referenceAt + 300);
    yield* TestClock.adjust(30_000);
    const warm = yield* prepareSelect(service);
    expect(bed.count("predictions:70120")).toBe(2);
    expect(bed.conditionalCount()).toBe(3);
    const departure = warm.green_b_inbound.departures[0];
    expect(departure?.departureAt).toBe(referenceAt + 360);
    expect(departure?.validatedAt).toBe(referenceAt + 30);
    expect(departure?.flags).not.toContain("stale");
  }),
);

it.effect(
  "mixed 200/304 traversal stays a scope transaction; a later-page failure preserves the prior generation and staged representations",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(referenceAt * 1000);
      const v1 = "Wed, 15 Jan 2030 12:00:00 GMT";
      const v2 = "Wed, 15 Jan 2030 12:00:30 GMT";
      const v3 = "Wed, 15 Jan 2030 12:01:00 GMT";

      const bed = testbed((scope, attempt) => {
        if (scope !== "predictions:70120") return { lastModified: v1 };

        // Two-page scope: cold pages; a changed first page whose representation
        // must never be committed because the second page then fails; then a
        // revalidated chain from the original representations.
        if (attempt === 1) return { lastModified: v1, next: true };

        if (attempt === 2) return { lastModified: v1 };

        if (attempt === 3) return { lastModified: v2, changed: true, variant: 1, next: true };

        if (attempt === 4) return { status: 503 };

        if (attempt === 5) return { lastModified: v1, delayMs: 1200 };

        return { lastModified: v3 };
      });

      const { service } = yield* engine(bed);
      yield* prepareSelect(service);
      expect(bed.count("predictions:70120")).toBe(2);
      yield* TestClock.adjust(30_000);
      const failed = yield* prepareSelect(service);
      // The later-page failure prevented complete replacement/renewal: the same
      // conservative validation instant, stale, with the original departure.
      const staleDeparture = failed.green_b_inbound.departures[0];
      expect(staleDeparture?.departureAt).toBe(referenceAt + 300);
      expect(staleDeparture?.validatedAt).toBe(referenceAt);
      expect(staleDeparture?.flags).toContain("stale");
      expect(failed.green_b_inbound.reasons).toContain("stale");
      // Scopes whose whole chains validated did renew.
      expect(failed["65_inbound"].departures[0]?.validatedAt).toBe(referenceAt + 30);
      yield* TestClock.adjust(30_000);
      const retriedFiber = yield* snapshotFiber(() => prepareSelect(service));
      yield* drive([retriedFiber.done], 250);
      const retried = yield* Deferred.await(retriedFiber.done);
      yield* Fiber.join(retriedFiber.fiber);
      // The changed first page was staged, never committed: the retry still
      // conditions on the original validator and accepts its 304, and the fresh
      // second page completes the mixed traversal as one transaction.
      expect(bed.conditionalValues()).not.toContain(v2);
      expect(bed.count("predictions:70120")).toBe(6);
      const renewed = retried.green_b_inbound.departures[0];
      expect(renewed?.departureAt).toBe(referenceAt + 300);
      // Conservative instant: traversal start (60s), though the delayed second
      // page completed over a second later. Last-Modified alone renews nothing.
      expect(renewed?.validatedAt).toBe(referenceAt + 60);
      expect(renewed?.flags).not.toContain("stale");
      expect(retried.green_b_inbound.reasons).not.toContain("stale");
    }),
);

it.effect(
  "a stalled revalidation page preserves the original deadline and leaves the generation untouched",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(referenceAt * 1000);
      const v1 = "Wed, 15 Jan 2030 12:00:00 GMT";
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();

      const bed = testbed((scope, attempt) => {
        if (scope !== "predictions:70120") return { lastModified: v1 };

        if (attempt === 1) return { lastModified: v1, next: true, onStart: started };

        if (attempt === 2) return { lastModified: v1 };

        if (attempt === 3) return { lastModified: v1 };

        if (attempt === 4) return { lastModified: v1, gate: release };

        return { lastModified: v1 };
      });

      const { service } = yield* engine(bed);
      const cold = yield* snapshotFiber(() => prepareSelect(service));
      yield* Deferred.await(started);
      yield* drive([cold.done], 250);
      yield* Fiber.join(cold.fiber);
      yield* TestClock.adjust(30_000);
      const warm = yield* snapshotFiber(() => prepareSelect(service));
      yield* drive([warm.done], 500);
      const outcomes = yield* Deferred.await(warm.done);
      yield* Fiber.join(warm.fiber);
      // The stalled page turned into an incomplete lookup exactly at the
      // original five-second deadline: no validation renewal, the prior
      // generation keeps its own conservative validation instant and is marked
      // stale by the completed-failure policy.
      const departure = outcomes.green_b_inbound.departures[0];
      expect(departure?.validatedAt).toBe(referenceAt);
      expect(departure?.flags).toContain("stale");
      expect(outcomes.green_b_inbound.reasons).toContain("stale");
      // No permit leaked by the aborted participant: once the page responds and
      // the applied scope cooldown passes, the scope revalidates normally.
      yield* Deferred.succeed(release, undefined);
      yield* TestClock.adjust(30_000);
      const recovered = yield* prepareSelect(service);
      expect(bed.count("predictions:70120")).toBe(6);
      expect(recovered.green_b_inbound.departures[0]?.validatedAt).toBe(referenceAt + 65);
      expect(recovered.green_b_inbound.reasons).not.toContain("stale");
    }),
);

it.effect(
  "concurrent callers coalesce a warm revalidation into one conditional refresh per scope",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(referenceAt * 1000);
      const lm = "Wed, 15 Jan 2030 12:00:00 GMT";
      const firstStarted = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();

      const bed = testbed((scope, attempt) =>
        attempt === 2 && scope === "predictions:70120"
          ? { lastModified: lm, onStart: firstStarted, gate: release }
          : { lastModified: lm },
      );

      const { service } = yield* engine(bed);
      yield* prepareSelect(service);
      yield* TestClock.adjust(30_000);
      const a = yield* snapshotFiber(() => prepareSelect(service));
      yield* Deferred.await(firstStarted);
      const b = yield* snapshotFiber(() => prepareSelect(service));
      yield* Deferred.succeed(release, undefined);
      yield* drive([a.done, b.done], 100);
      yield* Fiber.join(a.fiber);
      yield* Fiber.join(b.fiber);
      // One conditional revalidation per scope, shared by both callers.
      expect(bed.conditionalCount()).toBe(3);
      expect(bed.conditionalValues()).toEqual([lm, lm, lm]);
      expect(bed.count("predictions:70120")).toBe(2);
      expect(bed.count("predictions:70121")).toBe(2);
      expect(bed.total()).toBe(15);
      expect(bed.maxInFlight()).toBeLessThanOrEqual(3);
    }),
);
