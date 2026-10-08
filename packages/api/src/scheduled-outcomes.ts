import { Clock, Context, DateTime, Effect, Layer, Ref, Semaphore, SynchronizedRef } from "effect";
import { IdentityEvidence } from "./identity-evidence.ts";
import { MbtaSource, ServiceDay } from "./mbta-source.ts";
import { NormalizedOutcomes } from "./normalized-outcomes.ts";
import { Departure, ServiceOutcome, SnapshotUnavailable } from "./schema.ts";

const services = ["green_b_inbound", "green_b_outbound", "65_inbound"] as const;

/** Predictions refresh after 30 seconds of age and stay eligible for exactly 120. */
const predictionRefreshAge = 30;

const predictionValidity = 120;

/** Timetables refresh after one hour (or when required coverage is missing) and
 * stay eligible for exactly 24 hours from traversal-start validation. */
const timetableRefreshAge = 3600;

const timetableValidity = 86400;

/** Departures are displayed within [referenceAt, referenceAt + horizon]. */
const horizon = 5400;

/** Ordinary upstream failure cooldown per lookup scope. */
const ordinaryCooldownMs = 30_000;

/** Upstream 401/403 authentication cooldown, instance-wide (one shared key). */
const authCooldownMs = 300_000;

/** Instance-wide 429 pause when neither Retry-After nor a reset header is usable. */
const rateFallbackMs = 60_000;

/** Any parsed cooldown is clamped into this bound; unusable parses yield no cooldown. */
const maxCooldownSeconds = 3600;

/** Bounded redacted diagnostics ring length. */
const maxDiagnostics = 64;

/** Bounded redacted diagnostic entry: lookup scope, duration, upstream status,
 * cache outcome and applied cooldown. Entries never contain keys, raw bodies,
 * resource IDs or secret-bearing transport/schema error payloads. */
export interface DiagnosticEntry {
  readonly scope: string;
  readonly outcome: "refresh" | "retained" | "cooled" | "deadline" | "queued";
  readonly durationMs?: number;
  readonly status?: number;
  readonly cooldownSeconds?: number;
}

export class TransitDiagnostics extends Context.Service<
  TransitDiagnostics,
  { readonly recent: () => Effect.Effect<ReadonlyArray<DiagnosticEntry>> }
>()("beacon/TransitDiagnostics") {}

const clampCooldownSeconds = (seconds: number): number | null => {
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  const whole = Math.ceil(seconds);

  return whole > maxCooldownSeconds ? null : whole;
};

/** Retry-After as delta-seconds. */
const parseDeltaSeconds = (value: string | undefined): number | null => {
  if (value === undefined || !/^\d{1,5}$/.test(value.trim())) return null;

  return clampCooldownSeconds(Number(value.trim()));
};

/** Retry-After as an HTTP-date, always measured from the observed instant. */
const parseHttpDateSeconds = (value: string | undefined, nowMs: number): number | null => {
  if (value === undefined) return null;
  const at = Date.parse(value.trim());

  if (!Number.isFinite(at)) return null;

  return clampCooldownSeconds((at - nowMs) / 1000);
};

/** Rate-limit reset: epoch seconds (MBTA) or small delta seconds; magnitude decides. */
const parseResetSeconds = (value: string | undefined, nowMs: number): number | null => {
  if (value === undefined) return null;
  const trimmed = value.trim();

  if (!/^\d{1,10}$/.test(trimmed)) return null;
  const parsed = Number(trimmed);

  if (parsed > 1_000_000_000) return clampCooldownSeconds(parsed - nowMs / 1000);

  return clampCooldownSeconds(parsed);
};

interface Generation {
  readonly lookup: MbtaSource.Lookup;
  /** Conservative lower bound: traversal start, never completion of its last page. */
  readonly validatedAt: number;
  readonly invalidRecords: boolean;
  /** A due refresh failed after validation: the data is still eligible but stale. */
  readonly stale: boolean;
}

interface PredictionGeneration extends Generation {
  /** Instance-local traversal order, independent of clock resolution. */
  readonly revision: number;
}

interface PredictionTraversal {
  readonly lookup: MbtaSource.Lookup;
  readonly revision: number;
}

interface RetainedExclusion {
  readonly day: ServiceDay;
  readonly kind: "cancelled" | "skipped";
  readonly revision: number;
}

interface DepartureEvidence {
  readonly day: ServiceDay;
  readonly departureAt: number;
  readonly revision: number;
}

interface PredictionScope {
  generation?: PredictionGeneration;
  /** Last completed-but-unsuccessful prediction traversal. Bounded negative
   * evidence (a resolvable CANCELLED/SKIPPED) may be retained from it; positive
   * facts never escape an unsuccessful traversal. */
  truncated?: PredictionTraversal;
}

interface TimetableScope {
  generation?: Generation;
}

/** Retention plan computed purely by select and applied by commit. */
interface ServicePlan {
  /** Exclusion keys and source revisions eligible explicit positives reinstated. */
  readonly reinstate: Map<string, number>;
  /** Identified CANCELLED/SKIPPED exclusions to retain across responses. */
  readonly retained: Map<string, RetainedExclusion>;
  /** Established departure evidence, retained even before the departure passes. */
  readonly departures: Map<string, DepartureEvidence>;
}

interface SelectionBuffer {
  plan?: Plan;
}

interface Plan {
  /** Supported dates at the selecting request's final reference instant. */
  readonly supportedDays: ReadonlyArray<ServiceDay>;
  readonly perService: Map<MbtaSource.FixedService, ServicePlan>;
}

/**
 * Why Effect's cache/TTL primitives are not used here: the required semantics
 * are one cohesive domain state per application instance — validated source
 * generations with strict eligibility boundaries, retained cross-response
 * exclusions and past-departure protection, atomic generation replacement on
 * complete success, failure without validation renewal, and request-driven
 * supported-date cleanup that must remove several scopes together. Effect
 * caching is ordinary per-key TTL/dedupe machinery and cannot express those
 * coupled transitions; explicit retention is used instead.
 *
 * Shared refresh coordination: identical lookup scopes coalesce through
 * per-scope SynchronizedRef serialization plus a due-ness/deadline/cooldown
 * recheck after every queue (scope lock and permit queues included), so a
 * joining caller never extends an existing refresh's deadline and queued work
 * observes newly applied cooldowns. An instance-wide three-permit semaphore
 * bounds upstream HTTP requests across callers, kinds and pages (one permit
 * per lookup; pages inside a lookup are serial). Permits are taken before the
 * scope lock, so a lock holder always holds a permit and no permit waiter can
 * be blocked by a lock it needs. Conditional revalidations go
 * through the same permits, deadlines and cooldown policy as fresh requests.
 * Cooldowns (ordinary 30s per scope, 401/403 five-minute instance-wide
 * authentication, 429 instance-wide pause until the later usable Retry-After/
 * reset or a 60s fallback) never renew validation.
 *
 * Participant lifetimes: every refresh task runs inside the participating
 * request's prepare fiber. Cancelling one participant interrupts only that
 * participant's own tasks; shared instance state is only mutated by completed
 * steps, so another participant's work is never cancelled or corrupted by it.
 * Once no participant fibers remain, no upstream work continues and no
 * detached/background refresh is left running.
 */
/**
 * Accepted limitations, documented per the snapshot-state ticket: cached state
 * is instance-local, so a cold instance (process start) or an additional
 * application instance re-derives eligibility from the source and may briefly
 * re-serve a departure that another instance already suppressed; only one
 * instance's suppression evidence is expected to win in any deployment, and
 * multi-instance suppression is out of scope. Independent per-service
 * available/empty/unavailable outcomes are preserved within every response.
 * Live composition acquires dated GTFS-RT evidence under these same bounds;
 * fixture gating and explicitly synthetic engine scenarios remain separate.
 */
export const layer = Layer.effectContext(
  Effect.gen(function* () {
    const source = yield* MbtaSource.Service;
    const evidence = yield* IdentityEvidence.Service;
    // Instance-wide upstream coordination state, shared across callers.
    // At most three MBTA HTTP requests in flight (one permit per lookup; pages
    // inside a lookup are serial), shared across callers, kinds and pages.
    const httpPermits = yield* Semaphore.make(3);
    /** Ordinary-failure cooldown per lookup scope key (Unix ms until). Written
     * only inside that scope's SynchronizedRef lock. */
    const scopeCooldowns = new Map<string, number>();

    /** Instance-wide pauses (authentication 401/403, rate limit 429). */
    const pauseRef = yield* Ref.make<{ until: number; kind: "auth" | "rate" | "none" }>({
      until: 0,
      kind: "none",
    });

    const diagnosticLog = yield* Ref.make<ReadonlyArray<DiagnosticEntry>>([]);

    const recordDiagnostic = (entry: DiagnosticEntry) =>
      Ref.update(diagnosticLog, (list) =>
        list.length >= maxDiagnostics
          ? [...list.slice(list.length - maxDiagnostics + 1), entry]
          : [...list, entry],
      );

    const setPause = (until: number, kind: "auth" | "rate") =>
      Ref.update(pauseRef, (current) => (until > current.until ? { until, kind } : current));

    const predictionScopeKey = (service: MbtaSource.FixedService) => `predictions|${service}`;

    const timetableScopeKey = (service: MbtaSource.FixedService, day: ServiceDay) =>
      `timetable|${service}|${day}`;

    const cooling = (
      scopeKey: string,
      nowMs: number,
      pause: { until: number; kind: "auth" | "rate" | "none" },
    ): "auth" | "rate" | "scope" | null => {
      if (nowMs < pause.until) return pause.kind === "auth" ? "auth" : "rate";

      if (nowMs < (scopeCooldowns.get(scopeKey) ?? 0)) return "scope";

      return null;
    };

    /** Derive cooldown state from a finished lookup: the decisive status is the
     * last response's (pages after a rejection never start). MBTA rejections
     * stay transit-internal: they set cooldowns and degradation, never a direct
     * device 429/403. */
    const applyCooldownFromLookup = Effect.fn("ScheduledOutcomes.applyCooldown")(function* (
      scopeKey: string,
      lookup: MbtaSource.Lookup,
      nowMs: number,
    ) {
      const last = lookup.metadata[lookup.metadata.length - 1];
      const status = last?.status;

      if (last !== undefined && (status === 401 || status === 403)) {
        yield* setPause(nowMs + authCooldownMs, "auth");

        return { status, cooldownSeconds: authCooldownMs / 1000 };
      }

      if (last !== undefined && status === 429) {
        const usable = [
          parseDeltaSeconds(last.headers["retry-after"]) ??
            parseHttpDateSeconds(last.headers["retry-after"], nowMs),
          parseResetSeconds(last.headers["x-ratelimit-reset"], nowMs),
        ].filter((seconds): seconds is number => seconds !== null);

        const seconds = usable.length > 0 ? Math.max(...usable) : rateFallbackMs / 1000;
        yield* setPause(nowMs + seconds * 1000, "rate");

        return { status, cooldownSeconds: seconds };
      }

      if (lookup.coverage !== "complete") {
        scopeCooldowns.set(scopeKey, nowMs + ordinaryCooldownMs);

        return { status, cooldownSeconds: ordinaryCooldownMs / 1000 };
      }

      scopeCooldowns.delete(scopeKey);

      return { status, cooldownSeconds: undefined };
    });

    const zone = yield* DateTime.zoneMakeNamedEffect("America/New_York").pipe(
      Effect.mapError(() => new SnapshotUnavailable()),
    );

    const daysAt = (referenceAt: number) => {
      const day = DateTime.formatIsoDate(
        DateTime.setZone(DateTime.makeUnsafe(referenceAt * 1000), zone),
      );

      // UTC arithmetic on the calendar label, not on Boston instants (DST days vary in length).
      const label = Date.parse(day);

      return [-1, 0, 1].map((offset) =>
        MbtaSource.ServiceDay.make(new Date(label + offset * 86400000).toISOString().slice(0, 10)),
      );
    };

    // Instance-local state: one set of scopes per layer build, not per request
    // and not process-global. Complete source generations, identity evidence and
    // retained exclusions stay conceptually separate.
    let predictionRevision = 0;

    const predictionScopes = new Map<
      MbtaSource.FixedService,
      SynchronizedRef.SynchronizedRef<PredictionScope>
    >(services.map((service) => [service, SynchronizedRef.makeUnsafe<PredictionScope>({})]));

    const timetableScopes = new Map<string, SynchronizedRef.SynchronizedRef<TimetableScope>>();

    const timetableScope = (service: MbtaSource.FixedService, day: ServiceDay) => {
      const key = `${service}|${day}`;
      let ref = timetableScopes.get(key);

      if (ref === undefined) {
        ref = SynchronizedRef.makeUnsafe<TimetableScope>({});
        timetableScopes.set(key, ref);
      }

      return ref;
    };

    /** Identified exclusions retained across responses, keyed by full event
     * identity (service day + trip + stop + sequence). */
    const exclusions = new Map<string, RetainedExclusion>();
    /** Keep established departure times independently of source replacement.
     * They activate protection when past, even if no request saw the prediction
     * in the past before it disappeared. Future expired predictions still allow
     * schedules. Retention ends only at supported-date cleanup: an outage can
     * hide the later timetable longer than any departure display horizon. */
    const departureEvidence = new Map<string, DepartureEvidence>();

    const predictionDue = (ref: SynchronizedRef.SynchronizedRef<PredictionScope>, nowS: number) => {
      const generation = SynchronizedRef.getUnsafe(ref).generation;

      return generation === undefined || nowS >= generation.validatedAt + predictionRefreshAge;
    };

    const timetableDue = (ref: SynchronizedRef.SynchronizedRef<TimetableScope>, nowS: number) => {
      const generation = SynchronizedRef.getUnsafe(ref).generation;

      return generation === undefined || nowS >= generation.validatedAt + timetableRefreshAge;
    };

    /** Acquire one instance-wide upstream permit, bounded by the caller's own
     * remaining budget, then run `use` while holding it (released on every exit,
     * including interruption, so a cancelled participant never leaks a permit).
     * The permit is taken before the scope lock so a lock holder always holds a
     * permit: permit waiters can never be blocked by a lock they need. */
    const runWithPermit = Effect.fn("ScheduledOutcomes.runWithPermit")(function* (
      scopeKey: string,
      deadline: number,
      use: Effect.Effect<void>,
    ) {
      const nowMs = yield* Clock.currentTimeMillis;

      const gotPermit = yield* httpPermits.take(1).pipe(
        Effect.as(true),
        Effect.timeoutOrElse({
          duration: Math.max(0, deadline - nowMs),
          orElse: () => Effect.succeed(false),
        }),
      );

      if (!gotPermit) {
        // Queued longer than this participant's own budget: not an upstream
        // failure, so no cooldown applies.
        yield* recordDiagnostic({ scope: scopeKey, outcome: "queued" });

        return;
      }

      yield* Effect.ensuring(use, httpPermits.release(1));
    });

    const modifyPrediction = (
      service: MbtaSource.FixedService,
      scopeKey: string,
      deadline: number,
      onInvalid: () => void,
    ) => {
      const ref = predictionScopes.get(service)!;

      return SynchronizedRef.modifyEffect(
        ref,
        (current): Effect.Effect<readonly [undefined, PredictionScope]> =>
          Effect.gen(function* () {
            // Recheck after every queue (permit queues and this scope lock): an
            // overlapping request's refresh may already have renewed this scope,
            // this participant's budget may be spent, or a cooldown may have
            // been applied while this task waited.
            const nowMs = yield* Clock.currentTimeMillis;
            const nowS = Math.floor(nowMs / 1000);

            if (nowMs >= deadline) {
              yield* recordDiagnostic({ scope: scopeKey, outcome: "deadline" });

              return [undefined, current] as const;
            }

            const generation = current.generation;

            if (generation !== undefined && nowS < generation.validatedAt + predictionRefreshAge) {
              return [undefined, current] as const;
            }

            const pause = yield* Ref.get(pauseRef);
            const cooled = cooling(scopeKey, nowMs, pause);

            if (cooled !== null) {
              const untilMs =
                cooled === "scope" ? (scopeCooldowns.get(scopeKey) ?? nowMs) : pause.until;

              yield* recordDiagnostic({
                scope: scopeKey,
                outcome: "cooled",
                cooldownSeconds: Math.max(0, Math.ceil((untilMs - nowMs) / 1000)),
              });

              return [undefined, current] as const;
            }

            const observed = { invalidRecords: false };

            // Only bounded negative evidence may escape an unsuccessful traversal.
            // For predictions, a missing service day is the expected V3 evidence
            // gap that the identity-evidence gate owns; other unusable causes stay
            // visible degradation.
            const observer: MbtaSource.Observer = {
              invalidRecords: (detail) => {
                const expectedGap =
                  !detail.malformed &&
                  !detail.scopeMismatch &&
                  !detail.uninterpreted &&
                  detail.unresolved !== undefined &&
                  detail.unresolved.every((part) => part === "service_day");

                if (!expectedGap) {
                  observed.invalidRecords = true;
                  onInvalid();
                }
              },
            };

            const lookup = yield* source.predictions(service, deadline, observer);
            const finishedMs = yield* Clock.currentTimeMillis;
            const applied = yield* applyCooldownFromLookup(scopeKey, lookup, finishedMs);
            yield* recordDiagnostic({
              scope: scopeKey,
              outcome: lookup.coverage === "complete" ? "refresh" : "retained",
              durationMs: Math.max(0, finishedMs - nowMs),
              status: applied.status,
              cooldownSeconds: applied.cooldownSeconds,
            });
            const validatedAt = Math.floor(nowS);
            const revision = ++predictionRevision;

            if (lookup.coverage === "complete") {
              // A complete successful generation — including a complete empty —
              // replaces prior source data atomically.
              return [
                undefined,
                {
                  generation: {
                    lookup,
                    revision,
                    validatedAt,
                    invalidRecords: observed.invalidRecords,
                    stale: false,
                  },
                  truncated: undefined,
                },
              ] as const;
            }

            // Failure/incomplete traversal retains eligible old data without
            // validation renewal. A retained prediction generation becomes stale.
            const retained = generation === undefined ? undefined : { ...generation, stale: true };

            return [undefined, { generation: retained, truncated: { lookup, revision } }] as const;
          }),
      );
    };

    /** One refresh task for a prediction scope. Cheap due-ness and cooldown
     * checks before queueing; the authoritative rechecks run inside the scope
     * lock after this participant has queued on the permit and the lock. */
    const refreshPredictionTask = (
      service: MbtaSource.FixedService,
      deadline: number,
      onInvalid: () => void,
    ) =>
      Effect.gen(function* () {
        const scopeKey = predictionScopeKey(service);
        const ref = predictionScopes.get(service)!;
        const nowMs = yield* Clock.currentTimeMillis;

        if (nowMs >= deadline) return;

        if (!predictionDue(ref, Math.floor(nowMs / 1000))) return;
        const pause = yield* Ref.get(pauseRef);

        if (cooling(scopeKey, nowMs, pause) !== null) return;
        yield* runWithPermit(
          scopeKey,
          deadline,
          modifyPrediction(service, scopeKey, deadline, onInvalid),
        );
      });

    const modifyTimetable = (
      service: MbtaSource.FixedService,
      day: ServiceDay,
      scopeKey: string,
      deadline: number,
      onInvalid: () => void,
    ) => {
      const ref = timetableScope(service, day);

      return SynchronizedRef.modifyEffect(
        ref,
        (current): Effect.Effect<readonly [undefined, TimetableScope]> =>
          Effect.gen(function* () {
            // Recheck after every queue (permit queues and this scope lock).
            const nowMs = yield* Clock.currentTimeMillis;
            const nowS = Math.floor(nowMs / 1000);

            if (nowMs >= deadline) {
              yield* recordDiagnostic({ scope: scopeKey, outcome: "deadline" });

              return [undefined, current] as const;
            }

            const generation = current.generation;

            if (generation !== undefined && nowS < generation.validatedAt + timetableRefreshAge) {
              return [undefined, current] as const;
            }

            const pause = yield* Ref.get(pauseRef);
            const cooled = cooling(scopeKey, nowMs, pause);

            if (cooled !== null) {
              const untilMs =
                cooled === "scope" ? (scopeCooldowns.get(scopeKey) ?? nowMs) : pause.until;

              yield* recordDiagnostic({
                scope: scopeKey,
                outcome: "cooled",
                cooldownSeconds: Math.max(0, Math.ceil((untilMs - nowMs) / 1000)),
              });

              return [undefined, current] as const;
            }

            const observed = { invalidRecords: false };

            const observer: MbtaSource.Observer = {
              invalidRecords: () => {
                observed.invalidRecords = true;
                onInvalid();
              },
            };

            const lookup = yield* source.timetable(service, day, deadline, observer);
            const finishedMs = yield* Clock.currentTimeMillis;
            const applied = yield* applyCooldownFromLookup(scopeKey, lookup, finishedMs);
            yield* recordDiagnostic({
              scope: scopeKey,
              outcome: lookup.coverage === "complete" ? "refresh" : "retained",
              durationMs: Math.max(0, finishedMs - nowMs),
              status: applied.status,
              cooldownSeconds: applied.cooldownSeconds,
            });

            if (lookup.coverage === "complete") {
              // A complete successful generation replaces prior source data atomically.
              return [
                undefined,
                {
                  generation: {
                    lookup,
                    validatedAt: Math.floor(nowS),
                    invalidRecords: observed.invalidRecords,
                    stale: false,
                  },
                },
              ] as const;
            }

            // Failure/incomplete traversal retains eligible old data without
            // validation renewal.
            return [undefined, current] as const;
          }),
      );
    };

    const refreshTimetableTask = (
      service: MbtaSource.FixedService,
      day: ServiceDay,
      deadline: number,
      onInvalid: () => void,
    ) =>
      Effect.gen(function* () {
        const scopeKey = timetableScopeKey(service, day);
        const ref = timetableScope(service, day);
        const nowMs = yield* Clock.currentTimeMillis;

        if (nowMs >= deadline) return;

        if (!timetableDue(ref, Math.floor(nowMs / 1000))) return;
        const pause = yield* Ref.get(pauseRef);

        if (cooling(scopeKey, nowMs, pause) !== null) return;
        yield* runWithPermit(
          scopeKey,
          deadline,
          modifyTimetable(service, day, scopeKey, deadline, onInvalid),
        );
      });

    const service = NormalizedOutcomes.Service.of({
      prepare: Effect.fn("ScheduledOutcomes.prepare")(function* () {
        const startedAt = yield* Clock.currentTimeMillis;
        const deadline = startedAt + 5000;
        const nowS = Math.floor(startedAt / 1000);
        // Each adapter lookup runs pages serially and holds exactly one
        // instance-wide upstream permit, so at most three MBTA HTTP requests
        // (including body reads) are ever in flight across callers, kinds and
        // pages. 12 V3 scopes * 2 pages + one GTFS-RT feed = 25 requests
        // per cold live refresh (fixture/engine remain at 24).
        // All predictions get first opportunity; queued work shares the original
        // deadline. Request-local hints record invalid-record observations from
        // traversals whose generation was never installed (interrupted or
        // unsuccessful): the degradation must still be visible to this
        // request's selection. Scopes under cooldown or an instance-wide pause
        // are not queued for upstream work at all.
        const hints = new Set<MbtaSource.FixedService>();
        const observeHint = (service: MbtaSource.FixedService) => () => hints.add(service);
        const pause = yield* Ref.get(pauseRef);
        const due: Array<Effect.Effect<void>> = [];

        for (const service of services) {
          const scopeKey = predictionScopeKey(service);

          if (
            predictionDue(predictionScopes.get(service)!, nowS) &&
            cooling(scopeKey, startedAt, pause) === null
          )
            due.push(refreshPredictionTask(service, deadline, observeHint(service)));
        }

        for (const day of daysAt(nowS)) {
          for (const service of services) {
            const scopeKey = timetableScopeKey(service, day);

            if (
              timetableDue(timetableScope(service, day), nowS) &&
              cooling(scopeKey, startedAt, pause) === null
            )
              due.push(refreshTimetableTask(service, day, deadline, observeHint(service)));
          }
        }

        // The optional live feed shares the same global permits and deadline.
        // Queue after V3 so a feed outage cannot block scheduled fallback.
        if (evidence.refresh !== undefined)
          due.push(runWithPermit("gtfs-rt", deadline, evidence.refresh(deadline)));

        // Do not wait for a prediction-phase barrier: one hung prediction must not
        // prevent other workers from acquiring independent scheduled fallbacks.
        const work = Effect.forEach(due, (refreshEffect) => refreshEffect, {
          concurrency: 3,
          discard: true,
        });

        // One elapsed-time timer covers all phases/queueing, in addition to the adapter's
        // absolute deadline. Structured interruption joins unfinished work before selection.
        // Completed independent lookups survive; unfinished positive facts never escape.
        const remaining = Math.max(0, deadline - (yield* Clock.currentTimeMillis));
        yield* work.pipe(Effect.timeoutOrElse({ duration: remaining, orElse: () => Effect.void }));

        // Capture together without yielding: selection must not observe another
        // request's refresh or commit. Generations and retained values are replaced,
        // never mutated; copying their stores preserves this prepared view.
        const predictions = new Map(
          [...predictionScopes].map(([key, ref]) => [key, SynchronizedRef.getUnsafe(ref)]),
        );

        const timetables = new Map(
          [...timetableScopes].map(([key, ref]) => [
            key,
            SynchronizedRef.getUnsafe(ref).generation,
          ]),
        );

        const capturedEvidence = { resolve: evidence.snapshot?.() ?? evidence.resolve };
        const capturedExclusions = new Map(exclusions);
        const capturedDepartures = new Map(departureEvidence);
        // Select's buffered plan; each Prepared instance is request-local.
        const buffer: SelectionBuffer = {};

        return {
          select: (referenceAt: number) => {
            const supported = daysAt(referenceAt);

            const plan: Plan = {
              supportedDays: supported,
              perService: new Map(),
            };

            const selectOne = (service: MbtaSource.FixedService): ServiceOutcome => {
              const { generation, truncated } = predictions.get(service)!;

              const servicePlan: ServicePlan = {
                reinstate: new Map(),
                retained: new Map(),
                departures: new Map(),
              };

              plan.perService.set(service, servicePlan);

              return selectService({
                service,
                prediction: generation,
                truncated,
                hintInvalid: hints.has(service),
                timetableAt: (day) => timetables.get(`${service}|${day}`),
                supported,
                referenceAt,
                evidence: capturedEvidence,
                plan: servicePlan,
                retainedExclusions: capturedExclusions,
                departureEvidence: capturedDepartures,
              });
            };

            const outcomes = {
              green_b_inbound: selectOne("green_b_inbound"),
              green_b_outbound: selectOne("green_b_outbound"),
              "65_inbound": selectOne("65_inbound"),
            };

            // Buffer the plan for commit; select itself stays pure.
            buffer.plan = plan;

            return outcomes;
          },
          commit: Effect.fn("ScheduledOutcomes.commit")(() =>
            Effect.sync(() => {
              const current = buffer.plan;

              if (current === undefined) return;
              buffer.plan = undefined;
              const supported = current.supportedDays;

              for (const servicePlan of current.perService.values()) {
                for (const [key, revision] of servicePlan.reinstate) {
                  const retained = exclusions.get(key);

                  if (retained !== undefined && revision > retained.revision)
                    exclusions.delete(key);
                }

                for (const [key, retained] of servicePlan.retained) {
                  const existing = exclusions.get(key);

                  if (existing === undefined || retained.revision >= existing.revision)
                    exclusions.set(key, retained);
                }

                for (const [key, departure] of servicePlan.departures) {
                  const existing = departureEvidence.get(key);

                  if (existing === undefined || departure.revision > existing.revision)
                    departureEvidence.set(key, departure);
                }
              }

              // Supported-date cleanup at the final reference instant: remove
              // obsolete timetable, exclusion and protection state together.
              const keepDay = new Set<string>(supported);

              for (const [key, retained] of exclusions)
                if (!keepDay.has(retained.day)) exclusions.delete(key);

              for (const [key, departure] of departureEvidence)
                if (!keepDay.has(departure.day)) departureEvidence.delete(key);

              for (const [key] of timetableScopes) {
                const day = key.slice(key.indexOf("|") + 1);

                if (!keepDay.has(day)) timetableScopes.delete(key);
              }
            }),
          ),
        };
      }),
    });

    return Context.make(NormalizedOutcomes.Service, service).pipe(
      Context.add(
        TransitDiagnostics,
        TransitDiagnostics.of({
          recent: Effect.fn("ScheduledOutcomes.diagnostics.recent")(function* () {
            return yield* Ref.get(diagnosticLog);
          }),
        }),
      ),
    );
  }),
);

function selectService(input: {
  service: MbtaSource.FixedService;
  prediction?: PredictionGeneration;
  truncated?: PredictionTraversal;
  hintInvalid: boolean;
  timetableAt: (day: ServiceDay) => Generation | undefined;
  supported: ReadonlyArray<ServiceDay>;
  referenceAt: number;
  evidence: IdentityEvidence.Interface;
  plan: ServicePlan;
  retainedExclusions: Map<string, RetainedExclusion>;
  departureEvidence: Map<string, DepartureEvidence>;
}): ServiceOutcome {
  const {
    service,
    prediction: predictionGeneration,
    truncated,
    hintInvalid,
    timetableAt,
    supported,
    referenceAt,
    evidence,
  } = input;

  const reasons = new Set<ServiceOutcome["reasons"][number]>();

  if (predictionGeneration?.invalidRecords || hintInvalid) reasons.add("invalid_records");

  const predictionComplete =
    predictionGeneration !== undefined &&
    predictionGeneration.lookup.coverage === "complete" &&
    referenceAt >= predictionGeneration.validatedAt &&
    referenceAt < predictionGeneration.validatedAt + predictionValidity;

  if (!predictionComplete) reasons.add("lookup_failed");

  // Timetable events keyed by full identity: service day + trip + stop + sequence.
  const eventKey = (day: ServiceDay, trip: string, stop: string, sequence: number) =>
    JSON.stringify([day, trip, stop, sequence]);

  const daylessKey = (trip: string, stop: string, sequence: number) =>
    JSON.stringify([trip, stop, sequence]);

  const parse = (value: string) => Math.floor(Date.parse(value) / 1000);

  // All valid scheduled events per day, including no-pickup and arrival-only rows:
  // they cannot be selected but still exist as identity evidence candidates.
  const events = new Map<
    string,
    {
      day: ServiceDay;
      departureAt: number | null;
      validatedAt: number;
      validUntil: number;
      selectable: boolean;
      keyless: string;
    }
  >();

  // A boarding restriction is independent of timestamp usability and cannot
  // be overridden by a prediction or a duplicate timetable row.
  const noPickup = new Set<string>();
  const conflictedTimetables = new Set<string>();
  const candidateDays = new Map<string, ServiceDay[]>();

  const addCandidate = (key: string, day: ServiceDay) => {
    const list = candidateDays.get(key);

    if (list === undefined) candidateDays.set(key, [day]);
    else if (!list.includes(day)) list.push(day);
  };

  let timetableDegraded = false;

  for (const day of supported) {
    const generation = timetableAt(day);

    if (
      generation === undefined ||
      generation.lookup.coverage !== "complete" ||
      referenceAt < generation.validatedAt ||
      referenceAt >= generation.validatedAt + timetableValidity
    ) {
      reasons.add("lookup_failed");
      timetableDegraded = true;

      if (generation !== undefined && hasInvalidRecords(generation.lookup))
        reasons.add("invalid_records");
      continue;
    }

    const { lookup, validatedAt } = generation;

    if (hasInvalidRecords(lookup)) {
      reasons.add("invalid_records");
      timetableDegraded = true;
    }

    for (const fact of lookup.facts) {
      if (!validFact(fact) || fact.identity.serviceDay !== day) {
        reasons.add("invalid_records");
        timetableDegraded = true;
        continue;
      }

      const attributes = fact.source.attributes;
      const { trip, stop, stopSequence } = fact.identity;

      if (trip === null || stop === null || stopSequence === null) {
        reasons.add("invalid_records");
        timetableDegraded = true;
        continue;
      }

      const keyless = daylessKey(trip, stop, stopSequence);
      const key = eventKey(day, trip, stop, stopSequence);
      addCandidate(keyless, day);

      const departureAt =
        attributes.departure_time == null ? null : parse(attributes.departure_time);

      if (attributes.pickup_type === 1) noPickup.add(key);
      const selectable = departureAt !== null;

      if (conflictedTimetables.has(key)) continue;
      const previous = events.get(key);

      if (previous !== undefined && previous.departureAt !== departureAt) {
        // Keep a tombstone: a later duplicate cannot reinsert a rejected event.
        events.delete(key);
        conflictedTimetables.add(key);
        reasons.add("invalid_records");
        timetableDegraded = true;
        continue;
      }

      if (previous === undefined)
        events.set(key, {
          day,
          departureAt,
          validatedAt,
          validUntil: validatedAt + timetableValidity,
          selectable,
          keyless,
        });
    }
  }

  // Effective suppression for this response: retained identified exclusions,
  // retained past-departure protection and response-local exclusions. An
  // eligible explicit positive in this response reinstates the event.
  const suppressed = new Map<string, "cancelled" | "skipped" | "past">();

  for (const [key, retained] of input.retainedExclusions) suppressed.set(key, retained.kind);

  for (const [key, departure] of input.departureEvidence)
    if (departure.departureAt < referenceAt) suppressed.set(key, "past");

  // Established prediction events. A resolved day requires explicit dated
  // evidence (GTFS-RT in live mode), never candidate-count inference.
  interface Prediction {
    departureAt: number;
    arrivalAt: number | null;
    source: Departure["source"];
    flags: Departure["flags"];
    status: string | null;
    uncertainty: number | null;
  }

  const groupedPredictions = new Map<string, { day: ServiceDay; facts: MbtaSource.Fact[] }>();
  const predictions = new Map<string, Prediction>();

  const conflictedPredictions = new Set<string>();
  const resolvedDays = new Map<string, ServiceDay>();
  let unresolvedPredictions = 0;

  // Response-local exclusions apply within this response only; persistent kinds
  // are retained explicitly across responses.
  type ExclusionKind =
    | "cancelled"
    | "skipped"
    | "past_prediction"
    | "missing_departure"
    | "uncertainty";

  const exclusions = new Map<string, { kind: ExclusionKind; persistent: boolean }>();

  const exclude = (key: string, kind: ExclusionKind, persistent: boolean) => {
    // Persistent evidence always wins over a transient exclusion of the same key.
    const previous = exclusions.get(key);

    if (previous === undefined || (!previous.persistent && persistent))
      exclusions.set(key, { kind, persistent });
  };

  const evidenceValidity = new Map<string, number>();

  const collectPredictionFact = (fact: MbtaSource.Fact, revision: number): void => {
    // Unknown semantic evidence or failed scope matching stays unknown, never
    // reinterpreted as known eligibility.
    if (!fact.scopeMatches || fact.uninterpreted.length > 0) {
      unresolvedPredictions++;

      return;
    }

    const { trip, stop, stopSequence } = fact.identity;

    if (trip === null || stop === null || stopSequence === null) {
      unresolvedPredictions++;

      return;
    }

    const keyless = daylessKey(trip, stop, stopSequence);
    const a = fact.source.attributes;
    const status = a.schedule_relationship ?? null;

    const request: IdentityEvidence.Request = {
      candidateDays: candidateDays.get(keyless) ?? [],
      referenceAt,
    };

    const resolution = evidence.resolve(fact, request);

    if (resolution._tag === "Unresolved") {
      unresolvedPredictions++;

      return;
    }

    const key = eventKey(resolution.serviceDay, trip, stop, stopSequence);

    if (resolution.validUntil !== undefined)
      evidenceValidity.set(
        key,
        Math.min(evidenceValidity.get(key) ?? Infinity, resolution.validUntil),
      );
    // The evidence provider has dated this trip/stop/sequence event; timetable
    // rows for the same key on other days are not additional simultaneous events.
    resolvedDays.set(keyless, resolution.serviceDay);

    if (status === "CANCELLED" || status === "SKIPPED") {
      // Cancellation/skipped evidence overrides positive timestamps within the
      // response and is retained as persistent exclusion semantics.
      exclude(key, status === "CANCELLED" ? "cancelled" : "skipped", true);
      suppressed.set(key, status === "CANCELLED" ? "cancelled" : "skipped");
      input.plan.retained.set(key, {
        day: resolution.serviceDay,
        kind: status === "CANCELLED" ? "cancelled" : "skipped",
        revision,
      });

      return;
    }

    const group = groupedPredictions.get(key);

    if (group === undefined)
      groupedPredictions.set(key, { day: resolution.serviceDay, facts: [fact] });
    else group.facts.push(fact);
  };

  const processPredictionFact = (
    key: string,
    day: ServiceDay,
    fact: MbtaSource.Fact,
    revision: number,
  ): void => {
    const a = fact.source.attributes;
    const status = a.schedule_relationship ?? null;
    const departureAt = a.departure_time == null ? null : parse(a.departure_time);
    const arrivalAt = a.arrival_time == null ? null : parse(a.arrival_time);

    if (status === "NO_DATA") {
      // Explicit NO_DATA permits otherwise eligible scheduled fallback.
      return;
    }

    if (departureAt === null) {
      // Null or arrival-only times are not boarding departures: the prediction
      // and its matching schedule are both excluded.
      exclude(key, "missing_departure", false);

      return;
    }

    const uncertainty = a.departure_uncertainty ?? null;
    const route65 = service === "65_inbound";
    let source: Departure["source"] = "predicted";
    let flags: Departure["flags"] = [];

    if (route65) {
      // Route 65 departure uncertainty: null or below 300 predicted; 300
      // estimated; 301 predicted with delayed_uncertain; above 301 suppresses
      // the prediction AND the matching schedule.
      if (uncertainty === 300) source = "estimated";
      else if (uncertainty === 301) flags = ["delayed_uncertain"];
      else if (uncertainty !== null && uncertainty > 301) {
        exclude(key, "uncertainty", false);

        return;
      }
    } else if (
      uncertainty !== null &&
      uncertainty !== 60 &&
      uncertainty !== 120 &&
      uncertainty !== 360
    ) {
      // Green-B accepts 60, 120, 360 and null/missing uncertainty; other
      // non-null values exclude the prediction but permit the schedule.
      return;
    }

    // Only a newer complete generation can reinstate an identified exclusion.
    // A retained positive predating a partial cancellation is not new evidence.
    const retained = input.retainedExclusions.get(key);

    if (retained !== undefined && revision <= retained.revision) return;
    const previous = input.departureEvidence.get(key);

    if (previous !== undefined && revision < previous.revision) return;
    // Observe all eligible identified departures, not just the displayed top
    // three. Successful omission/expiry cannot erase a time witnessed earlier.
    input.plan.departures.set(key, { day, departureAt, revision });

    if (departureAt < referenceAt) {
      exclude(key, "past_prediction", false);

      return;
    }

    if (suppressed.delete(key)) {
      input.plan.reinstate.set(key, revision);
    }

    predictions.set(key, { departureAt, arrivalAt, source, flags, status, uncertainty });
  };

  if (predictionComplete && predictionGeneration !== undefined) {
    for (const fact of predictionGeneration.lookup.facts)
      collectPredictionFact(fact, predictionGeneration.revision);
  }

  if (truncated !== undefined) {
    // Independently proven partial negative evidence from an unsuccessful
    // traversal may add an exclusion; partial positive evidence neither
    // reinstates nor becomes a complete generation.
    for (const fact of truncated.lookup.facts) {
      if (
        fact.scopeMatches &&
        fact.uninterpreted.length === 0 &&
        fact.identity.trip !== null &&
        fact.identity.stop !== null &&
        fact.identity.stopSequence !== null &&
        (fact.source.attributes.schedule_relationship === "CANCELLED" ||
          fact.source.attributes.schedule_relationship === "SKIPPED")
      ) {
        collectPredictionFact(fact, truncated.revision);
      }
    }
  }

  // Reconcile the whole dated event before selection. Explicit negatives win
  // independent of page/record order; contradictory positives cannot keep the
  // first timestamp or reinsert it through a later duplicate.
  for (const [key, { day, facts }] of groupedPredictions) {
    if (exclusions.has(key) || noPickup.has(key)) continue;

    const signatures = new Set(
      facts.map((fact) => {
        const a = fact.source.attributes;

        return JSON.stringify([
          a.schedule_relationship ?? null,
          a.departure_time == null ? null : parse(a.departure_time),
          a.arrival_time == null ? null : parse(a.arrival_time),
          a.departure_uncertainty ?? null,
        ]);
      }),
    );

    if (signatures.size > 1) {
      conflictedPredictions.add(key);
      continue;
    }

    const fact = facts[0];

    if (fact !== undefined && predictionGeneration !== undefined)
      processPredictionFact(key, day, fact, predictionGeneration.revision);
  }

  const degraded =
    predictionGeneration !== undefined &&
    (predictionGeneration.lookup.malformedRecords > 0 ||
      predictionGeneration.lookup.facts.some(
        (fact) => !fact.scopeMatches || fact.uninterpreted.length > 0,
      ));

  if (unresolvedPredictions > 0 || conflictedPredictions.size > 0 || degraded) {
    reasons.add("invalid_records");
  }

  const predictionDegraded =
    unresolvedPredictions > 0 || conflictedPredictions.size > 0 || degraded;

  if (!predictionComplete || predictionDegraded) reasons.add("realtime_unavailable");

  const predictionStale = predictionComplete && predictionGeneration?.stale === true;

  if (predictionStale) reasons.add("stale");

  const withStaleFlag = (flags: Departure["flags"]): Departure["flags"] =>
    predictionStale && flags.length < 2 ? [...flags, "stale"] : flags;

  const candidates: Array<{ key: string; departure: Departure }> = [];

  for (const [key, event] of events) {
    if (noPickup.has(key) || suppressed.has(key) || exclusions.has(key)) continue;
    const chosen = predictions.get(key);

    // An arrival-only timetable needs an established boarding prediction;
    // explicit no-pickup was excluded independently above.
    if (!chosen && !event.selectable) continue;
    // A resolved prediction dates this trip/stop/sequence event; timetable rows
    // for the same key on other days are not additional simultaneous events.
    const resolvedDay = resolvedDays.get(event.keyless);

    if (!chosen && resolvedDay !== undefined && event.day !== resolvedDay) continue;

    // Eligible predictions win matching schedules.
    const departure: Departure = chosen
      ? {
          departureAt: chosen.departureAt,
          source: chosen.source,
          validatedAt: predictionGeneration!.validatedAt,
          validUntil: Math.min(
            predictionGeneration!.validatedAt + predictionValidity,
            evidenceValidity.get(key) ?? Infinity,
          ),
          flags: withStaleFlag(chosen.flags),
        }
      : {
          departureAt: event.departureAt!,
          source: "scheduled",
          validatedAt: event.validatedAt,
          validUntil: event.validUntil,
          flags: [],
        };

    if (departure.departureAt < referenceAt || departure.departureAt > referenceAt + horizon)
      continue;
    candidates.push({ key, departure });
  }

  // Resolved predictions whose matching timetable event is absent (ADDED/no match).
  for (const [key, chosen] of predictions) {
    if (noPickup.has(key) || suppressed.has(key) || exclusions.has(key) || events.has(key))
      continue;

    const departure: Departure = {
      departureAt: chosen.departureAt,
      source: chosen.source,
      validatedAt: predictionGeneration!.validatedAt,
      validUntil: Math.min(
        predictionGeneration!.validatedAt + predictionValidity,
        evidenceValidity.get(key) ?? Infinity,
      ),
      flags: withStaleFlag(chosen.flags),
    };

    if (departure.departureAt < referenceAt || departure.departureAt > referenceAt + horizon)
      continue;
    candidates.push({ key, departure });
  }

  candidates.sort((a, b) => {
    const order = a.departure.departureAt - b.departure.departureAt;

    if (order !== 0) return order;

    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });
  const departures = candidates.slice(0, 3).map((candidate) => candidate.departure);

  if (departures.length > 0) {
    if (departures.some((d) => d.source === "scheduled")) {
      reasons.add("scheduled");
      reasons.add("realtime_unavailable");
    }

    if (departures.some((d) => d.source === "estimated")) reasons.add("estimated");
  }

  const reliable =
    predictionComplete && !predictionDegraded && unresolvedPredictions === 0 && !timetableDegraded;

  return {
    state: departures.length > 0 ? "available" : reliable ? "empty" : "unavailable",
    reasons: [...reasons],
    departures,
  };
}

function validFact(fact: MbtaSource.Fact): boolean {
  return (
    fact.scopeMatches && fact.identity.unresolved.length === 0 && fact.uninterpreted.length === 0
  );
}

function hasInvalidRecords(lookup: MbtaSource.Lookup): boolean {
  return lookup.malformedRecords > 0 || lookup.facts.some((fact) => !validFact(fact));
}

export * as ScheduledOutcomes from "./scheduled-outcomes.ts";
