import { Clock, DateTime, Effect, Layer } from "effect";
import { IdentityEvidence } from "./identity-evidence.ts";
import { MbtaSource, ServiceDay } from "./mbta-source.ts";
import { NormalizedOutcomes } from "./normalized-outcomes.ts";
import { Departure, ServiceOutcome, SnapshotUnavailable } from "./schema.ts";

const services = ["green_b_inbound", "green_b_outbound", "65_inbound"] as const;
interface Generation {
  readonly lookup: MbtaSource.Lookup;
  /** Conservative lower bound: traversal start, never completion of its last page. */
  readonly validatedAt: number;
}
interface ScopeView {
  prediction?: Generation;
  invalidRecords?: boolean;
  readonly timetables: Map<MbtaSource.ServiceDay, Generation>;
}

/** Internal composition. Reconciliation uses only explicitly evidenced prediction
 * identity; no date inference, cache or retained cross-request evidence. */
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
    return NormalizedOutcomes.Service.of({
      prepare: Effect.fn("ScheduledOutcomes.prepare")(function* () {
        const startedAt = yield* Clock.currentTimeMillis;
        const deadline = startedAt + 5000;
        const days = daysAt(Math.floor(startedAt / 1000));
        const views: Record<MbtaSource.FixedService, ScopeView> = {
          green_b_inbound: { timetables: new Map() },
          green_b_outbound: { timetables: new Map() },
          "65_inbound": { timetables: new Map() },
        };
        const acquire = Effect.fn("ScheduledOutcomes.acquire")(function* (
          service: MbtaSource.FixedService,
          day?: MbtaSource.ServiceDay,
        ) {
          const now = yield* Clock.currentTimeMillis;
          if (now >= deadline) return;
          // Only bounded negative evidence may escape an interrupted traversal.
          // For predictions, a missing service day is the expected V3 evidence
          // gap that the identity-evidence gate owns; other unusable causes stay
          // visible degradation.
          const observer: MbtaSource.Observer = {
            invalidRecords: (detail) => {
              const expectedGap =
                day === undefined &&
                !detail.malformed &&
                !detail.scopeMismatch &&
                !detail.uninterpreted &&
                detail.unresolved !== undefined &&
                detail.unresolved.every((part) => part === "service_day");
              if (!expectedGap) views[service].invalidRecords = true;
            },
          };
          const lookup = yield* day === undefined
            ? source.predictions(service, deadline, observer)
            : source.timetable(service, day, deadline, observer);
          const generation = { lookup, validatedAt: Math.floor(now / 1000) };
          if (day === undefined) views[service].prediction = generation;
          else views[service].timetables.set(day, generation);
        });
        // Each adapter lookup runs pages serially. Three lookup workers therefore also
        // bound HTTP (including body reads) to three. 12 scopes * 2 pages = 24 requests.
        // All predictions get first opportunity; queued work shares the original deadline.
        const scopes: ReadonlyArray<{
          readonly service: MbtaSource.FixedService;
          readonly day?: MbtaSource.ServiceDay;
        }> = [
          ...services.map((service) => ({ service })),
          ...days.flatMap((day) => services.map((service) => ({ service, day }))),
        ];
        // Do not wait for a prediction-phase barrier: one hung prediction must not
        // prevent other workers from acquiring independent scheduled fallbacks.
        const work = Effect.forEach(scopes, ({ service, day }) => acquire(service, day), {
          concurrency: 3,
          discard: true,
        });
        // One elapsed-time timer covers all phases/queueing, in addition to the adapter's
        // absolute deadline. Structured interruption joins unfinished work before selection.
        // Completed independent lookups survive; unfinished positive facts never escape.
        const remaining = Math.max(0, deadline - (yield* Clock.currentTimeMillis));
        yield* work.pipe(Effect.timeoutOrElse({ duration: remaining, orElse: () => Effect.void }));
        return {
          select: (referenceAt) => {
            const supported = daysAt(referenceAt);
            return {
              green_b_inbound: selectService(
                "green_b_inbound",
                views.green_b_inbound,
                supported,
                referenceAt,
                evidence,
              ),
              green_b_outbound: selectService(
                "green_b_outbound",
                views.green_b_outbound,
                supported,
                referenceAt,
                evidence,
              ),
              "65_inbound": selectService(
                "65_inbound",
                views["65_inbound"],
                supported,
                referenceAt,
                evidence,
              ),
            };
          },
        };
      }),
    });
  }),
);

function selectService(
  service: MbtaSource.FixedService,
  view: ScopeView,
  days: ReadonlyArray<ServiceDay>,
  referenceAt: number,
  evidence: IdentityEvidence.Interface,
): ServiceOutcome {
  const reasons = new Set<ServiceOutcome["reasons"][number]>();
  if (view.invalidRecords) reasons.add("invalid_records");
  const prediction = view.prediction;
  const predictionComplete =
    prediction !== undefined &&
    prediction.lookup.coverage === "complete" &&
    referenceAt >= prediction.validatedAt &&
    referenceAt < prediction.validatedAt + 120;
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
  for (const day of days) {
    const generation = view.timetables.get(day);
    if (
      generation === undefined ||
      generation.lookup.coverage !== "complete" ||
      referenceAt < generation.validatedAt ||
      referenceAt >= generation.validatedAt + 86400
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
          validUntil: validatedAt + 86400,
          selectable,
          keyless,
        });
    }
  }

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
  // Transient exclusions apply within this response only; persistent kinds are
  // kept explicit for the subsequent retention ticket.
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
  if (predictionComplete && prediction !== undefined) {
    for (const fact of prediction.lookup.facts) {
      // Unknown semantic evidence or failed scope matching stays unknown, never
      // reinterpreted as known eligibility.
      if (!fact.scopeMatches || fact.uninterpreted.length > 0) {
        unresolvedPredictions++;
        continue;
      }
      const { trip, stop, stopSequence } = fact.identity;
      if (trip === null || stop === null || stopSequence === null) {
        unresolvedPredictions++;
        continue;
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
        continue;
      }
      if (conflictedPredictions.has(keyless)) continue;
      const request: IdentityEvidence.Request = {
        candidateDays: candidateDays.get(keyless) ?? [],
        referenceAt,
      };
      const resolution = evidence.resolve(fact, request);
      if (resolution._tag === "Unresolved") {
        unresolvedPredictions++;
        continue;
      }
      const key = eventKey(resolution.serviceDay, trip, stop, stopSequence);
      // The evidence provider has dated this trip/stop/sequence event; timetable
      // rows for the same key on other days are not additional simultaneous events.
      resolvedDays.set(keyless, resolution.serviceDay);
      if (status === "CANCELLED" || status === "SKIPPED") {
        // Cancellation/skipped evidence overrides positive timestamps within the
        // response and is retained as persistent exclusion semantics.
        exclude(key, status === "CANCELLED" ? "cancelled" : "skipped", true);
        continue;
      }
      if (status === "NO_DATA") {
        // Explicit NO_DATA permits otherwise eligible scheduled fallback.
        continue;
      }
      if (departureAt === null) {
        // Null or arrival-only times are not boarding departures: the prediction
        // and its matching schedule are both excluded.
        exclude(key, "missing_departure", false);
        continue;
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
          continue;
        }
      } else if (
        uncertainty !== null &&
        uncertainty !== 60 &&
        uncertainty !== 120 &&
        uncertainty !== 360
      ) {
        // Green-B accepts 60, 120, 360 and null/missing uncertainty; other
        // non-null values exclude the prediction but permit the schedule.
        continue;
      }
      if (departureAt < referenceAt) {
        // Past-prediction protection: a past prediction must not reappear at its
        // later scheduled time within this response.
        exclude(key, "past_prediction", false);
        continue;
      }
      predictions.set(key, { departureAt, arrivalAt, source, flags, status, uncertainty });
    }
  }
  if (
    unresolvedPredictions > 0 ||
    conflictedPredictions.size > 0 ||
    (prediction !== undefined &&
      (prediction.lookup.malformedRecords > 0 ||
        prediction.lookup.facts.some(
          (fact) => !fact.scopeMatches || fact.uninterpreted.length > 0,
        )))
  ) {
    reasons.add("invalid_records");
  }
  const predictionDegraded =
    unresolvedPredictions > 0 ||
    conflictedPredictions.size > 0 ||
    (prediction !== undefined &&
      (prediction.lookup.malformedRecords > 0 ||
        prediction.lookup.facts.some(
          (fact) => !fact.scopeMatches || fact.uninterpreted.length > 0,
        )));
  if (!predictionComplete || predictionDegraded) reasons.add("realtime_unavailable");

  const predictionGeneration = prediction;
  const candidates: Array<{ key: string; departure: Departure }> = [];
  for (const [key, event] of events) {
    if (exclusions.has(key)) continue;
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
          validUntil: predictionGeneration!.validatedAt + 120,
          flags: chosen.flags,
        }
      : {
          departureAt: event.departureAt!,
          source: "scheduled",
          validatedAt: event.validatedAt,
          validUntil: event.validUntil,
          flags: [],
        };
    if (departure.departureAt < referenceAt || departure.departureAt > referenceAt + 5400) continue;
    candidates.push({ key, departure });
  }
  // Resolved predictions whose matching timetable event is absent (ADDED/no match).
  for (const [key, chosen] of predictions) {
    if (exclusions.has(key) || events.has(key)) continue;
    const departure: Departure = {
      departureAt: chosen.departureAt,
      source: chosen.source,
      validatedAt: predictionGeneration!.validatedAt,
      validUntil: predictionGeneration!.validatedAt + 120,
      flags: chosen.flags,
    };
    if (departure.departureAt < referenceAt || departure.departureAt > referenceAt + 5400) continue;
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
