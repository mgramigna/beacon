import { Clock, DateTime, Effect, Layer } from "effect";
import { MbtaSource } from "./mbta-source.ts";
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

/** Internal scheduled-only composition. No prediction date inference, cache or retained evidence. */
export const layer = Layer.effect(
  NormalizedOutcomes.Service,
  Effect.gen(function* () {
    const source = yield* MbtaSource.Service;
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
          const observer: MbtaSource.Observer = {
            invalidRecords: () => {
              views[service].invalidRecords = true;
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
              green_b_inbound: selectService(views.green_b_inbound, supported, referenceAt),
              green_b_outbound: selectService(views.green_b_outbound, supported, referenceAt),
              "65_inbound": selectService(views["65_inbound"], supported, referenceAt),
            };
          },
        };
      }),
    });
  }),
);

function selectService(
  view: ScopeView,
  days: ReadonlyArray<MbtaSource.ServiceDay>,
  referenceAt: number,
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
  // Public V3 predictions cannot prove service day, including null-time cancellations.
  // Even a unique timetable candidate is not proof. Never suppress an unrelated event.
  const invalidPrediction =
    prediction !== undefined &&
    (prediction.lookup.malformedRecords > 0 || prediction.lookup.facts.length > 0);
  if (invalidPrediction) reasons.add("invalid_records");
  if (!predictionComplete || invalidPrediction) reasons.add("realtime_unavailable");

  let reliableCoverage = predictionComplete && !invalidPrediction;
  const candidates = new Map<string, Departure>();
  const conflicts = new Set<string>();
  for (const day of days) {
    const generation = view.timetables.get(day);
    if (
      generation === undefined ||
      generation.lookup.coverage !== "complete" ||
      referenceAt < generation.validatedAt ||
      referenceAt >= generation.validatedAt + 86400
    ) {
      reasons.add("lookup_failed");
      reliableCoverage = false;
      if (generation !== undefined && hasInvalidRecords(generation.lookup))
        reasons.add("invalid_records");
      continue;
    }
    const { lookup, validatedAt } = generation;
    if (hasInvalidRecords(lookup)) {
      reasons.add("invalid_records");
      reliableCoverage = false;
    }
    for (const fact of lookup.facts) {
      if (!validFact(fact) || fact.identity.serviceDay !== day) {
        reasons.add("invalid_records");
        reliableCoverage = false;
        continue;
      }
      const attributes = fact.source.attributes;
      const identity = JSON.stringify([
        day,
        fact.identity.trip,
        fact.identity.stop,
        fact.identity.stopSequence,
      ]);
      if (attributes.pickup_type === 1 || attributes.departure_time == null) {
        conflicts.add(identity);
        continue;
      }
      const departureAt = Math.floor(Date.parse(attributes.departure_time) / 1000);
      const departure: Departure = {
        departureAt,
        source: "scheduled",
        validatedAt,
        validUntil: validatedAt + 86400,
        flags: [],
      };
      const previous = candidates.get(identity);
      if (previous !== undefined && previous.departureAt !== departureAt) {
        conflicts.add(identity);
        reasons.add("invalid_records");
        reliableCoverage = false;
      } else candidates.set(identity, departure);
    }
  }
  const departures = [...candidates]
    .filter(
      ([identity, departure]) =>
        !conflicts.has(identity) &&
        departure.departureAt >= referenceAt &&
        departure.departureAt <= referenceAt + 5400,
    )
    .sort(([a, x], [b, y]) => x.departureAt - y.departureAt || (a < b ? -1 : a > b ? 1 : 0))
    .slice(0, 3)
    .map(([, departure]) => departure);
  if (departures.length > 0) {
    reasons.add("scheduled");
    reasons.add("realtime_unavailable");
  }
  return {
    state: departures.length > 0 ? "available" : reliableCoverage ? "empty" : "unavailable",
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
