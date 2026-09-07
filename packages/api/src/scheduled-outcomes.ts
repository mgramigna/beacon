import { Clock, DateTime, Effect, Layer, SynchronizedRef } from "effect";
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

interface Generation {
  readonly lookup: MbtaSource.Lookup;
  /** Conservative lower bound: traversal start, never completion of its last page. */
  readonly validatedAt: number;
  readonly invalidRecords: boolean;
  /** A due refresh failed after validation: the data is still eligible but stale. */
  readonly stale: boolean;
}
interface PredictionScope {
  generation?: Generation;
  /** Last completed-but-unsuccessful prediction traversal. Bounded negative
   * evidence (a resolvable CANCELLED/SKIPPED) may be retained from it; positive
   * facts never escape an unsuccessful traversal. */
  truncated?: MbtaSource.Lookup;
}
interface TimetableScope {
  generation?: Generation;
}

/** Retention plan computed purely by select and applied by commit. */
interface ServicePlan {
  /** Retained exclusion/protection keys an eligible explicit positive reinstated. */
  readonly reinstate: Set<string>;
  /** Identified CANCELLED/SKIPPED exclusions to retain across responses. */
  readonly retained: Map<string, "cancelled" | "skipped">;
  /** Past-prediction protection windows (key -> until, Unix seconds). */
  readonly protect: Map<string, number>;
}
interface Plan {
  /** The final reference instant of the selecting request. */
  readonly referenceAt: number;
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
 * coupled transitions; explicit retention is used instead. Refresh coalescing
 * per lookup scope is provided by per-scope SynchronizedRef serialization with
 * a due-ness recheck under the lock.
 */
/**
 * Accepted limitations, documented per the snapshot-state ticket: cached state
 * is instance-local, so a cold instance (process start) or an additional
 * application instance re-derives eligibility from the source and may briefly
 * re-serve a departure that another instance already suppressed; only one
 * instance's suppression evidence is expected to win in any deployment, and
 * multi-instance suppression is out of scope. Independent per-service
 * available/empty/unavailable outcomes are preserved within every response.
 * Incomplete live development mode stays disabled: only the offline fixture
 * composition is wired for local serving.
 */
export const layer = Layer.effect(
  NormalizedOutcomes.Service,
  Effect.gen(function* () {
    const source = yield* MbtaSource.Service;
    const evidence = yield* IdentityEvidence.Service;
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
    const exclusions = new Map<string, "cancelled" | "skipped">();
    /** Past-prediction protection is kept separately from response replacement:
     * a departure observed in the past must not reappear at its later timetable
     * time after prediction expiry or successful emptiness. Bounded: each entry
     * expires once its own display horizon has passed. */
    const pastProtected = new Map<string, number>();
    const eventDay = (key: string): string => JSON.parse(key)[0] as string;

    const predictionDue = (ref: SynchronizedRef.SynchronizedRef<PredictionScope>, nowS: number) => {
      const generation = SynchronizedRef.getUnsafe(ref).generation;
      return generation === undefined || nowS >= generation.validatedAt + predictionRefreshAge;
    };
    const timetableDue = (ref: SynchronizedRef.SynchronizedRef<TimetableScope>, nowS: number) => {
      const generation = SynchronizedRef.getUnsafe(ref).generation;
      return generation === undefined || nowS >= generation.validatedAt + timetableRefreshAge;
    };

    const refreshPrediction = (
      service: MbtaSource.FixedService,
      deadline: number,
      onInvalid: () => void,
    ) => {
      const ref = predictionScopes.get(service)!;
      return SynchronizedRef.modifyEffect(
        ref,
        (current): Effect.Effect<readonly [undefined, PredictionScope]> =>
          Effect.gen(function* () {
            // Recheck under the scope lock: an overlapping request's refresh may
            // already have renewed this scope, and this body must not duplicate it.
            const nowMs = yield* Clock.currentTimeMillis;
            const nowS = Math.floor(nowMs / 1000);
            if (nowMs >= deadline) return [undefined, current] as const;
            const generation = current.generation;
            if (generation !== undefined && nowS < generation.validatedAt + predictionRefreshAge) {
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
            const validatedAt = Math.floor(nowS);
            if (lookup.coverage === "complete") {
              // A complete successful generation — including a complete empty —
              // replaces prior source data atomically.
              return [
                undefined,
                {
                  generation: {
                    lookup,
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
            return [undefined, { generation: retained, truncated: lookup }] as const;
          }),
      );
    };

    const refreshTimetable = (
      service: MbtaSource.FixedService,
      day: ServiceDay,
      deadline: number,
      onInvalid: () => void,
    ) => {
      const ref = timetableScope(service, day);
      return SynchronizedRef.modifyEffect(
        ref,
        (current): Effect.Effect<readonly [undefined, TimetableScope]> =>
          Effect.gen(function* () {
            const nowMs = yield* Clock.currentTimeMillis;
            const nowS = Math.floor(nowMs / 1000);
            if (nowMs >= deadline) return [undefined, current] as const;
            const generation = current.generation;
            if (generation !== undefined && nowS < generation.validatedAt + timetableRefreshAge) {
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

    return NormalizedOutcomes.Service.of({
      prepare: Effect.fn("ScheduledOutcomes.prepare")(function* () {
        const startedAt = yield* Clock.currentTimeMillis;
        const deadline = startedAt + 5000;
        const nowS = Math.floor(startedAt / 1000);
        // Each adapter lookup runs pages serially. Three lookup workers therefore also
        // bound HTTP (including body reads) to three. 12 scopes * 2 pages = 24 requests.
        // All predictions get first opportunity; queued work shares the original deadline.
        // Request-local hints record invalid-record observations from traversals
        // whose generation was never installed (interrupted or unsuccessful):
        // the degradation must still be visible to this request's selection.
        const hints = new Set<MbtaSource.FixedService>();
        const observeHint = (service: MbtaSource.FixedService) => () => hints.add(service);
        const due: Array<Effect.Effect<void>> = [];
        for (const service of services) {
          const ref = predictionScopes.get(service)!;
          if (predictionDue(ref, nowS))
            due.push(refreshPrediction(service, deadline, observeHint(service)));
        }
        for (const day of daysAt(nowS)) {
          for (const service of services) {
            const ref = timetableScope(service, day);
            if (timetableDue(ref, nowS))
              due.push(refreshTimetable(service, day, deadline, observeHint(service)));
          }
        }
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
        // Select's buffered plan; each Prepared instance is request-local.
        const buffer: { plan?: Plan } = {};
        return {
          select: (referenceAt: number) => {
            const supported = daysAt(referenceAt);
            const plan: Plan = {
              referenceAt,
              supportedDays: supported,
              perService: new Map(),
            };
            const selectOne = (service: MbtaSource.FixedService): ServiceOutcome => {
              const { generation, truncated } = SynchronizedRef.getUnsafe(
                predictionScopes.get(service)!,
              );
              const servicePlan: ServicePlan = {
                reinstate: new Set(),
                retained: new Map(),
                protect: new Map(),
              };
              plan.perService.set(service, servicePlan);
              return selectService({
                service,
                prediction: generation,
                truncated,
                hintInvalid: hints.has(service),
                timetableAt: (day) => {
                  const ref = timetableScopes.get(`${service}|${day}`);
                  return ref === undefined ? undefined : SynchronizedRef.getUnsafe(ref).generation;
                },
                supported,
                referenceAt,
                evidence,
                plan: servicePlan,
                retainedExclusions: exclusions,
                pastProtected,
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
                for (const key of servicePlan.reinstate) {
                  exclusions.delete(key);
                  pastProtected.delete(key);
                }
                for (const [key, kind] of servicePlan.retained) exclusions.set(key, kind);
                for (const [key, until] of servicePlan.protect) {
                  const existing = pastProtected.get(key);
                  pastProtected.set(key, Math.max(existing ?? until, until));
                }
              }
              // Supported-date cleanup at the final reference instant: remove
              // obsolete timetable, exclusion and protection state together.
              const keepDay = new Set<string>(supported);
              const keep = (key: string) => keepDay.has(eventDay(key));
              for (const key of exclusions.keys()) if (!keep(key)) exclusions.delete(key);
              for (const key of pastProtected.keys()) {
                if (!keep(key) || current.referenceAt >= pastProtected.get(key)!)
                  pastProtected.delete(key);
              }
              for (const [key] of timetableScopes) {
                const day = key.slice(key.indexOf("|") + 1);
                if (!keepDay.has(day)) timetableScopes.delete(key);
              }
            }),
          ),
        };
      }),
    });
  }),
);

function selectService(input: {
  service: MbtaSource.FixedService;
  prediction?: Generation;
  truncated?: MbtaSource.Lookup;
  hintInvalid: boolean;
  timetableAt: (day: ServiceDay) => Generation | undefined;
  supported: ReadonlyArray<ServiceDay>;
  referenceAt: number;
  evidence: IdentityEvidence.Interface;
  plan: ServicePlan;
  retainedExclusions: Map<string, "cancelled" | "skipped">;
  pastProtected: Map<string, number>;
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
      const selectable = departureAt !== null && attributes.pickup_type !== 1;
      const previous = events.get(key);
      if (previous !== undefined && previous.departureAt !== departureAt) {
        // Distinct sources disagree about the same event identity: unusable.
        events.delete(key);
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
  for (const [key, kind] of input.retainedExclusions) suppressed.set(key, kind);
  for (const [key] of input.pastProtected) suppressed.set(key, "past");

  // Established prediction events. Live V3 predictions stay unresolved; a
  // resolved day requires explicit evidence, never candidate-count inference.
  interface Prediction {
    departureAt: number;
    arrivalAt: number | null;
    source: Departure["source"];
    flags: Departure["flags"];
    status: string | null;
    uncertainty: number | null;
  }
  const seen = new Map<string, string>();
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
  const processPredictionFact = (fact: MbtaSource.Fact): void => {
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
    const departureAt = a.departure_time == null ? null : parse(a.departure_time);
    const arrivalAt = a.arrival_time == null ? null : parse(a.arrival_time);
    const signature = JSON.stringify([status, departureAt, arrivalAt, a.departure_uncertainty]);
    const previous = seen.get(keyless);
    if (previous === undefined) seen.set(keyless, signature);
    else if (previous !== signature) {
      conflictedPredictions.add(keyless);
      unresolvedPredictions++;
      return;
    }
    if (conflictedPredictions.has(keyless)) return;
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
    // The evidence provider has dated this trip/stop/sequence event; timetable
    // rows for the same key on other days are not additional simultaneous events.
    resolvedDays.set(keyless, resolution.serviceDay);
    if (status === "CANCELLED" || status === "SKIPPED") {
      // Cancellation/skipped evidence overrides positive timestamps within the
      // response and is retained as persistent exclusion semantics.
      exclude(key, status === "CANCELLED" ? "cancelled" : "skipped", true);
      suppressed.set(key, status === "CANCELLED" ? "cancelled" : "skipped");
      input.plan.retained.set(key, status === "CANCELLED" ? "cancelled" : "skipped");
      return;
    }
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
    if (departureAt < referenceAt) {
      // Past-prediction protection: a past prediction must not reappear at its
      // later scheduled time within this response or after expiry. The window
      // is bounded by the departure's own display horizon and extended while
      // the later timetable time is still observed.
      exclude(key, "past_prediction", false);
      input.plan.protect.set(
        key,
        Math.max(departureAt + horizon, input.plan.protect.get(key) ?? 0),
      );
      return;
    }
    // An eligible explicit positive reinstates retained suppression of this event.
    if (suppressed.delete(key)) {
      input.plan.reinstate.add(key);
    }
    predictions.set(key, { departureAt, arrivalAt, source, flags, status, uncertainty });
  };

  if (predictionComplete && predictionGeneration !== undefined) {
    for (const fact of predictionGeneration.lookup.facts) processPredictionFact(fact);
  } else if (truncated !== undefined) {
    // Independently proven partial negative evidence from an unsuccessful
    // traversal may add an exclusion; partial positive evidence neither
    // reinstates nor becomes a complete generation.
    for (const fact of truncated.facts) {
      if (
        fact.scopeMatches &&
        fact.uninterpreted.length === 0 &&
        fact.identity.trip !== null &&
        fact.identity.stop !== null &&
        fact.identity.stopSequence !== null &&
        (fact.source.attributes.schedule_relationship === "CANCELLED" ||
          fact.source.attributes.schedule_relationship === "SKIPPED")
      ) {
        processPredictionFact(fact);
      }
    }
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
    if (suppressed.has(key) || exclusions.has(key)) continue;
    // Past-departure protection tracks the later timetable time's own window.
    const protectedUntil = input.pastProtected.get(key);
    if (protectedUntil !== undefined && event.departureAt !== null)
      input.plan.protect.set(
        key,
        Math.max(event.departureAt + horizon, input.plan.protect.get(key) ?? 0),
      );
    const chosen = predictions.get(key);
    // Without an established prediction, explicit no-pickup and arrival-only
    // timetable rows remain excluded.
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
          validUntil: predictionGeneration!.validatedAt + predictionValidity,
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
    if (exclusions.has(key) || events.has(key)) continue;
    const departure: Departure = {
      departureAt: chosen.departureAt,
      source: chosen.source,
      validatedAt: predictionGeneration!.validatedAt,
      validUntil: predictionGeneration!.validatedAt + predictionValidity,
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
