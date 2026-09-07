import { expect, it } from "@effect/vitest";
import { Clock, Deferred, Effect, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import { HttpClient, HttpClientResponse } from "effect/unstable/http";
import { ConfigProvider } from "effect";
import { IdentityEvidence, type Resolution } from "../src/identity-evidence.ts";
import { MbtaSource, type ServiceDay } from "../src/mbta-source.ts";
import { NormalizedOutcomes } from "../src/normalized-outcomes.ts";
import { ScheduledOutcomes, TransitDiagnostics } from "../src/scheduled-outcomes.ts";
import { SnapshotUnavailable } from "../src/schema.ts";
import type { ServiceOutcomes } from "../src/schema.ts";

const key = "0123456789abcdef".repeat(4);
const referenceAt = Date.parse("2030-01-15T12:00:00Z") / 1000;
const today = "2030-01-15" as ServiceDay;
const config = ConfigProvider.layer(
  ConfigProvider.fromUnknown({ DEVICE_KEY: key, MBTA_API_KEY: "synthetic-mbta-key" }),
);
type Transport = Parameters<typeof HttpClient.make>[0];
const page = (data: unknown[] = [], next: string | null = null) => ({ data, links: { next } });

const datedEvidence = (days: Readonly<Record<string, ServiceDay>>) =>
  IdentityEvidence.synthetic((fact): Resolution => {
    const day = fact.identity.trip === null ? undefined : days[fact.identity.trip];
    return day === undefined
      ? { _tag: "Unresolved", reason: "missing" }
      : { _tag: "Resolved", serviceDay: day };
  });

const evidence = datedEvidence({ "trip-65": today, "trip-gb": today });

const record = (url: URL, trip: string, at: number, attributes: Record<string, unknown> = {}) => ({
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
}

interface Bed {
  readonly transport: Transport;
  /** Upstream HTTP calls per scope key (predictions:<stop>, schedule:<stop>:<day>). */
  readonly count: (scope: string) => number;
  readonly total: () => number;
  readonly maxInFlight: () => number;
}

/** Deterministic test transport: per-scope, per-attempt behavior; sleeps and
 * gates run on the TestClock; in-flight concurrency is tracked exactly. */
const testbed = (behavior?: (scope: string, attempt: number) => AttemptBehavior): Bed => {
  const counts = new Map<string, number>();
  let inFlight = 0;
  let maxSeen = 0;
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
      if (plan.onStart !== undefined) yield* Deferred.succeed(plan.onStart, undefined);
      if (plan.gate !== undefined) yield* Deferred.await(plan.gate);
      if (plan.delayMs !== undefined) yield* Effect.sleep(plan.delayMs);
      const at = referenceAt + 300;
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
      return HttpClientResponse.fromWeb(
        request,
        new Response(JSON.stringify(page(records)), {
          status: plan.status ?? 200,
          headers: plan.headers ?? {},
        }),
      );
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
