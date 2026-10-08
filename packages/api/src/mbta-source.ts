import {
  Cache,
  Clock,
  Config,
  Context,
  Effect,
  Layer,
  Option,
  Redacted,
  Schema,
  Scope,
  Stream,
} from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/unstable/http";

export const FixedService = Schema.Literals(["green_b_inbound", "green_b_outbound", "65_inbound"]);

export type FixedService = typeof FixedService.Type;

const scopes = {
  green_b_inbound: { route: "Green-B", stop: "70120", direction: 1 },
  green_b_outbound: { route: "Green-B", stop: "70121", direction: 0 },
  "65_inbound": { route: "65", stop: "1272", direction: 1 },
} as const;

export const ServiceDay = Schema.String.check(
  Schema.makeFilter(
    (s) =>
      /^\d{4}-\d{2}-\d{2}$/.test(s) &&
      Number.isFinite(Date.parse(s)) &&
      new Date(s).toISOString().slice(0, 10) === s,
  ),
).pipe(Schema.brand("MbtaServiceDay"));

export type ServiceDay = typeof ServiceDay.Type;

const text = Schema.String.check(Schema.isMaxLength(1024));

const id = text.check(Schema.isMinLength(1));

const timestamp = text.check(
  Schema.makeFilter(
    (s) =>
      /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(
        s,
      ) &&
      Schema.is(ServiceDay)(s.slice(0, 10)) &&
      Number.isFinite(Date.parse(s)),
  ),
);

const maybeText = Schema.optionalKey(Schema.NullOr(text));

const maybeInt = Schema.optionalKey(Schema.NullOr(Schema.Int));

const relationship = (type: string) =>
  Schema.optionalKey(
    Schema.Struct({
      data: Schema.NullOr(Schema.Struct({ id, type: Schema.Literal(type) })),
    }),
  );

// Pinned MBTA prediction_view.ex and schedule_view.ex; no resource-ID parsing.
const Resource = Schema.Struct({
  id,
  type: Schema.Literals(["prediction", "schedule"]),
  attributes: Schema.Struct({
    arrival_time: Schema.optionalKey(Schema.NullOr(timestamp)),
    departure_time: Schema.optionalKey(Schema.NullOr(timestamp)),
    direction_id: maybeInt,
    stop_sequence: Schema.optionalKey(
      Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    ),
    arrival_uncertainty: maybeInt,
    departure_uncertainty: maybeInt,
    schedule_relationship: maybeText,
    revenue: maybeText,
    update_type: maybeText,
    status: maybeText,
    trip_headsign: maybeText,
    stop_headsign: maybeText,
    last_trip: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
    pickup_type: maybeInt,
    drop_off_type: maybeInt,
    timepoint: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  }),
  relationships: Schema.Struct({
    route: relationship("route"),
    stop: relationship("stop"),
    trip: relationship("trip"),
    vehicle: relationship("vehicle"),
  }),
});

const Envelope = Schema.Struct({
  data: Schema.Array(Schema.Unknown),
  links: Schema.optionalKey(
    Schema.Struct({
      next: Schema.optionalKey(Schema.NullOr(text)),
      first: Schema.optionalKey(Schema.Unknown),
      last: Schema.optionalKey(Schema.Unknown),
      prev: Schema.optionalKey(Schema.Unknown),
    }),
  ),
});

export const ProblemCode = Schema.Literals([
  "transport",
  "timeout",
  "http",
  "redirect",
  "envelope",
  "record",
  "scope",
  "pagination",
  "page_limit",
  "record_limit",
  "byte_limit",
  "input",
]);

export class Problem extends Schema.TaggedError<Problem>()("MbtaSource.Problem", {
  code: ProblemCode,
  page: Schema.Int,
  record: Schema.optionalKey(Schema.Int),
  status: Schema.optionalKey(Schema.Int),
}) {}

export class ConfigurationError extends Schema.TaggedError<ConfigurationError>()(
  "MbtaSource.ConfigurationError",
  {},
) {}

export interface Fact {
  readonly source: typeof Resource.Type;
  readonly scopeMatches: boolean;
  /** Raw semantic values are never classified into boarding/display eligibility. */
  readonly uninterpreted: ReadonlyArray<string>;
  readonly identity: {
    readonly serviceDay: ServiceDay | null;
    readonly trip: string | null;
    readonly stop: string | null;
    readonly stopSequence: number | null;
    readonly unresolved: ReadonlyArray<"service_day" | "trip" | "stop" | "stop_sequence">;
  };
}

export interface Metadata {
  readonly page: number;
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
}

export interface Lookup {
  readonly coverage: "complete" | "incomplete" | "failed";
  readonly facts: ReadonlyArray<Fact>;
  readonly sourceRecords: number;
  readonly malformedRecords: number;
  readonly scopeMismatches: number;
  readonly diagnostics: ReadonlyArray<Problem>;
  readonly metadata: ReadonlyArray<Metadata>;
}

/** Optional, synchronous negative-evidence observer; never publishes partial positive facts.
 * Details distinguish record-level causes so upper layers can treat expected
 * identity gaps (such as undated predictions) separately from unusable records. */
export interface Observer {
  readonly invalidRecords: (detail: {
    readonly malformed?: boolean;
    readonly scopeMismatch?: boolean;
    readonly uninterpreted?: boolean;
    readonly unresolved?: ReadonlyArray<Fact["identity"]["unresolved"][number]>;
  }) => void;
}

export interface Interface {
  /** Absolute Unix milliseconds; one deadline covers the entire lookup.
   * Pages revalidate conditionally against exact cached representations from
   * earlier complete traversals in this instance: If-Modified-Since is sent
   * only with an exactly matching cached page body (canonical request URL and
   * pinned API version) and a usable Last-Modified validator; a 304 is accepted
   * only with that cached body and its reconstructed, validated chain. Cached
   * or revalidated data says nothing about vehicle-observation freshness. */
  readonly predictions: (
    service: FixedService,
    deadline: number,
    observer?: Observer,
  ) => Effect.Effect<Lookup>;
  readonly timetable: (
    service: FixedService,
    day: ServiceDay,
    deadline: number,
    observer?: Observer,
  ) => Effect.Effect<Lookup>;
}

export class Service extends Context.Service<Service, Interface>()("beacon/MbtaSource") {}

const origin = "https://api-v3.mbta.com";

const apiVersion = "2021-01-09";

const maxBytes = 1024 * 1024;

/** Only an IMF-fixdate Last-Modified value is a usable revalidation validator. */
const usableValidator =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/;

/** One cacheable page representation: the exact response body plus its
 * Last-Modified validator. A cached body is re-served only for an exactly
 * matching conditional request (canonical request URL plus pinned API version).
 * Revalidation is cache machinery, not evidence: neither a 304, a validation
 * instant nor Last-Modified establishes vehicle-observation freshness. */
interface CachedPage {
  readonly version: string;
  readonly body: string;
  readonly lastModified: string;
}

const semanticFields = [
  "schedule_relationship",
  "revenue",
  "update_type",
  "pickup_type",
  "drop_off_type",
] as const satisfies ReadonlyArray<keyof typeof Resource.Type.attributes>;

const semanticValues = {
  schedule_relationship: ["CANCELLED", "SKIPPED", "NO_DATA", "ADDED", "UNSCHEDULED"],
  update_type: ["MID_TRIP", "AT_TERMINAL", "REVERSE_TRIP"],
  revenue: ["REVENUE", "NON_REVENUE"],
  pickup_type: [0, 1, 2, 3],
  drop_off_type: [0, 1, 2, 3],
} satisfies Record<(typeof semanticFields)[number], ReadonlyArray<string | number | boolean>>;

/** Inject an unmodified, non-retrying HttpClient transport (not followRedirects).
 * Fetch transports are forced to manual redirects below; other transports must
 * return redirects without following them. Transports must participate in withScope
 * (HttpClient.make / Fetch), provide interruptible reads, and settle finalizers
 * promptly after abort. Arbitrary hostile finalizers cannot be deadline-bounded.
 * No endpoint/runtime wiring is supplied.
 */
const make = (key: string) =>
  Effect.gen(function* () {
    if (!key.trim() || !/^[\x21-\x7e]+$/.test(key)) return yield* new ConfigurationError();
    const client = HttpClient.withScope(yield* HttpClient.HttpClient);

    /** Instance-local representation storage, not a transport lookup cache.
     * 12 active scopes (3 predictions + 3 services × 3 timetable days) × 2 pages
     * fit. LRU eviction bounds retained bodies to 24 × maxBytes (24 MiB UTF-8,
     * at most 48 MiB UTF-16 payload, excluding object overhead). Dated URLs
     * cannot accumulate forever. Reads never fetch: eviction means the next
     * request is unconditional, not that a validator survives without its body.
     * Keys include endpoint, filters, explicit service day and pagination. */
    const pageCache = yield* Cache.make({
      capacity: 24,
      lookup: (_href: string): Effect.Effect<CachedPage> =>
        Effect.die("Page representations must be explicitly committed"),
    });

    const lookup = Effect.fn("MbtaSource.lookup")(function* (
      service: FixedService,
      day: ServiceDay | undefined,
      deadline: number,
      observer?: Observer,
    ) {
      let invalidObserved = false;

      const observeInvalid: Observer["invalidRecords"] = (detail) => {
        if (!invalidObserved) {
          invalidObserved = true;
          observer?.invalidRecords(detail);
        }
      };

      const facts: Fact[] = [];
      const diagnostics: Problem[] = [];
      const metadata: Metadata[] = [];
      let sourceRecords = 0;
      let malformedRecords = 0;
      let scopeMismatches = 0;
      let pages = 0;

      const result = (coverage: Lookup["coverage"]): Lookup => ({
        coverage,
        facts,
        sourceRecords,
        malformedRecords,
        scopeMismatches,
        diagnostics,
        metadata,
      });

      const fail = (problem: Problem) => {
        diagnostics.push(problem);

        return result(pages > 0 || sourceRecords > 0 ? "incomplete" : "failed");
      };

      if (
        !Schema.is(FixedService)(service) ||
        (day !== undefined && !Schema.is(ServiceDay)(day)) ||
        !Number.isFinite(deadline)
      )
        return fail(new Problem({ code: "input", page: 0 }));
      const remaining = deadline - (yield* Clock.currentTimeMillis);

      if (remaining <= 0) return fail(new Problem({ code: "timeout", page: 0 }));
      const scope = scopes[service];
      const initial = new URL(day === undefined ? "/predictions" : "/schedules", origin);
      initial.searchParams.set("filter[route]", scope.route);
      initial.searchParams.set("filter[stop]", scope.stop);
      initial.searchParams.set("filter[direction_id]", String(scope.direction));
      initial.searchParams.set("page[limit]", "500");
      initial.searchParams.set("page[offset]", "0");

      if (day !== undefined) initial.searchParams.set("filter[date]", day);
      else initial.searchParams.set("filter[revenue]", "REVENUE,NON_REVENUE");
      const visited = new Set<string>();
      /** Representation updates observed during this traversal. They join the
       * shared cache only after the whole chain validated, so a later-page
       * failure never leaves a partially revalidated cache behind. */
      const staged = new Map<string, CachedPage>();

      /** Fetch one page, or conditionally revalidate it against the exact cached
       * representation for this request identity. A 304 is accepted only with
       * that cached body; the pagination chain is then validated from the
       * reconstructed envelope exactly as for a fresh page. A missing-body 304
       * is never successful validation. */
      const revalidatePage = (url: URL, page: number) =>
        Effect.scopedWith((bodyScope) =>
          Effect.scoped(
            Effect.gen(function* () {
              const problem = (code: typeof ProblemCode.Type) => new Problem({ code, page });
              const cached = Option.getOrUndefined(yield* Cache.getOption(pageCache, url.href));

              const conditional =
                cached !== undefined &&
                cached.version === apiVersion &&
                usableValidator.test(cached.lastModified);

              const request = HttpClientRequest.get(url.href).pipe(
                HttpClientRequest.setHeader("x-api-key", key),
                HttpClientRequest.setHeader("MBTA-Version", apiVersion),
                HttpClientRequest.acceptJson,
              );

              const response = yield* client
                .execute(
                  conditional
                    ? HttpClientRequest.setHeader(request, "if-modified-since", cached.lastModified)
                    : request,
                )
                .pipe(Effect.mapError(() => problem("transport")));

              const headers: Record<string, string> = {};

              for (const name of [
                "last-modified",
                "retry-after",
                "x-ratelimit-limit",
                "x-ratelimit-remaining",
                "x-ratelimit-reset",
              ]) {
                const value = response.headers[name];

                // Header values are untrusted, and may reflect credentials.
                if (value !== undefined)
                  headers[name] = value
                    .split(key)
                    .join("[REDACTED]")
                    .replace(/[\r\n]/g, "")
                    .slice(0, 256);
              }

              metadata.push({ page, status: response.status, headers });

              if (response.status >= 300 && response.status < 400 && response.status !== 304)
                return yield* problem("redirect");

              if (response.status === 304) {
                if (!conditional) return yield* new Problem({ code: "http", page, status: 304 });

                const envelope = yield* Effect.try({
                  try: () => {
                    const json: unknown = JSON.parse(cached.body);

                    return Schema.decodeUnknownEffect(Envelope)(json);
                  },
                  catch: () => problem("envelope"),
                }).pipe(
                  Effect.flatten,
                  Effect.mapError(() => problem("envelope")),
                );

                return {
                  envelope,
                  representation: undefined,
                } as const;
              }

              if (response.status !== 200)
                return yield* new Problem({ code: "http", page, status: response.status });
              let bytes = 0;
              let body = "";
              const decoder = new TextDecoder("utf-8", { fatal: true });
              // Keep reader cleanup outside the request scope: abort must precede
              // reader.cancel(), which may itself wait for transport abort.
              const pull = yield* Stream.toPull(response.stream).pipe(Scope.provide(bodyScope));
              yield* Stream.fromPull(Effect.succeed(pull)).pipe(
                Stream.mapError(() => problem("transport")),
                Stream.runForEach((chunk) =>
                  Effect.gen(function* () {
                    bytes += chunk.byteLength;

                    if (bytes > maxBytes) return yield* problem("byte_limit");
                    body += yield* Effect.try({
                      try: () => decoder.decode(chunk, { stream: true }),
                      catch: () => problem("envelope"),
                    });
                  }),
                ),
              );

              const envelope = yield* Effect.try({
                try: () => {
                  const json: unknown = JSON.parse(body + decoder.decode());

                  return Schema.decodeUnknownEffect(Envelope)(json);
                },
                catch: () => problem("envelope"),
              }).pipe(
                Effect.flatten,
                Effect.mapError(() => problem("envelope")),
              );

              const lastModified = response.headers["last-modified"];

              return {
                envelope,
                representation:
                  lastModified !== undefined && usableValidator.test(lastModified)
                    ? { version: apiVersion, body, lastModified }
                    : undefined,
              } as const;
            }),
          ),
        );

      const traversal = Effect.gen(function* () {
        let url = initial;

        for (let page = 1; page <= 2; page++) {
          const problem = (code: typeof ProblemCode.Type) => new Problem({ code, page });

          if ((yield* Clock.currentTimeMillis) >= deadline) return yield* problem("timeout");
          url.searchParams.sort();

          if (visited.has(url.href)) return yield* problem("pagination");
          visited.add(url.href);
          const { envelope, representation } = yield* revalidatePage(url, page);

          if (representation !== undefined) staged.set(url.href, representation);
          sourceRecords += envelope.data.length;

          if (envelope.data.length > 500) return yield* problem("record_limit");

          for (const [index, raw] of envelope.data.entries()) {
            const decoded = yield* Schema.decodeUnknownEffect(Resource)(raw).pipe(Effect.result);

            if (decoded._tag === "Failure") {
              malformedRecords++;
              observeInvalid({ malformed: true });

              if (diagnostics.length < 32)
                diagnostics.push(new Problem({ code: "record", page, record: index }));
              continue;
            }

            const source = decoded.success;
            const a = source.attributes;
            const trip = source.relationships.trip?.data?.id ?? null;
            const stop = source.relationships.stop?.data?.id ?? null;
            const stopSequence = a.stop_sequence ?? null;

            const scopeMatches =
              source.type === (day === undefined ? "prediction" : "schedule") &&
              source.relationships.route?.data?.id === scope.route &&
              stop === scope.stop &&
              a.direction_id === scope.direction;

            if (!scopeMatches) observeInvalid({ scopeMismatch: true });

            if (!scopeMatches) {
              scopeMismatches++;

              if (diagnostics.length < 32)
                diagnostics.push(new Problem({ code: "scope", page, record: index }));
            }

            const unresolved: Fact["identity"]["unresolved"][number][] = [];

            if (day === undefined) unresolved.push("service_day");

            if (trip === null) unresolved.push("trip");

            if (stop === null) unresolved.push("stop");

            if (stopSequence === null) unresolved.push("stop_sequence");

            const uninterpreted = semanticFields.filter((field) => {
              const value = a[field];

              return value != null && !semanticValues[field].some((known) => known === value);
            });

            if (unresolved.length > 0 || uninterpreted.length > 0) {
              interface IdentityObservation {
                unresolved?: Fact["identity"]["unresolved"];
                uninterpreted?: boolean;
              }

              const detail: IdentityObservation = {};

              if (unresolved.length > 0) detail.unresolved = unresolved;

              if (uninterpreted.length > 0) detail.uninterpreted = true;
              observeInvalid(detail);
            }

            facts.push({
              source,
              scopeMatches,
              uninterpreted,
              identity: { serviceDay: day ?? null, trip, stop, stopSequence, unresolved },
            });
          }

          pages++;

          if ((yield* Clock.currentTimeMillis) >= deadline) return yield* problem("timeout");
          const next = envelope.links?.next;

          if (next === null) return result("complete");

          if (next === undefined) {
            const links = envelope.links;

            // MBTA's terminal offsets have first=0 and last=current. The wire
            // serializer can omit nil next; absence alone is not terminal evidence.
            const matchesPage = (link: Option.Option<string>, offset: number): boolean => {
              if (Option.isNone(link)) return false;
              const value = link.value;

              try {
                const candidate = new URL(value);
                const expected = new URL(initial);
                expected.searchParams.set("page[offset]", String(offset));
                expected.searchParams.sort();
                candidate.searchParams.sort();

                return (
                  candidate.origin === origin &&
                  candidate.pathname === initial.pathname &&
                  !candidate.username &&
                  !candidate.password &&
                  !candidate.hash &&
                  candidate.search === expected.search
                );
              } catch {
                return false;
              }
            };

            const offset = (page - 1) * 500;

            if (
              matchesPage(Schema.decodeUnknownOption(text)(links?.first), 0) &&
              matchesPage(Schema.decodeUnknownOption(text)(links?.last), offset) &&
              (links?.prev === undefined ||
                (offset === 0
                  ? links.prev === null
                  : matchesPage(Schema.decodeUnknownOption(text)(links.prev), offset - 500)))
            )
              return result("complete");

            // Plain empty list rendering has no pagination metadata. Do not let
            // an empty page override present but contradictory terminal links.
            if (
              envelope.data.length === 0 &&
              links?.first === undefined &&
              links?.last === undefined &&
              links?.prev === undefined
            )
              return result("complete");

            return yield* problem("pagination");
          }

          const candidate = yield* Effect.try({
            try: () => new URL(next, url),
            catch: () => problem("pagination"),
          });

          if (
            candidate.origin !== origin ||
            candidate.pathname !== initial.pathname ||
            candidate.username ||
            candidate.password ||
            candidate.hash
          )
            return yield* problem("pagination");
          const expected = new URL(initial);
          const offset = candidate.searchParams.get("page[offset]");

          if (
            offset === null ||
            !/^(0|[1-9]\d*)$/.test(offset) ||
            !Number.isSafeInteger(Number(offset)) ||
            Number(offset) !== Number(url.searchParams.get("page[offset]")) + 500
          )
            return yield* problem("pagination");
          expected.searchParams.set("page[offset]", offset);
          expected.searchParams.sort();
          candidate.searchParams.sort();

          if (candidate.search !== expected.search || visited.has(candidate.href))
            return yield* problem("pagination");

          if (page === 2) return yield* problem("page_limit");
          url = candidate;
        }

        return result("incomplete");
      });

      const outcome = yield* traversal.pipe(
        Effect.timeoutOrElse({
          duration: remaining,
          orElse: () => Effect.fail(new Problem({ code: "timeout", page: pages + 1 })),
        }),
        Effect.catchTag("MbtaSource.Problem", (problem) => Effect.succeed(fail(problem))),
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        // Disable transport spans: HttpClient failures otherwise carry secret-bearing requests.
        Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      );

      // Representations from this traversal join the shared cache only after the
      // whole chain validated; an incomplete or failed traversal never leaves a
      // partially revalidated cache behind, and pages revalidated with a 304 keep
      // their existing cached representation untouched.
      if (outcome.coverage === "complete")
        yield* Effect.forEach(staged, ([href, entry]) => Cache.set(pageCache, href, entry), {
          discard: true,
        }).pipe(Effect.uninterruptible);

      return outcome;
    });

    return Service.of({
      predictions: Effect.fn("MbtaSource.predictions")((service, deadline, observer) =>
        lookup(service, undefined, deadline, observer),
      ),
      timetable: Effect.fn("MbtaSource.timetable")((service, day, deadline, observer) =>
        lookup(service, day, deadline, observer),
      ),
    });
  });

/** Explicit credential for offline fixture compositions that own a synthetic,
 * non-secret key. Same fail-closed validation as the Config-backed layer. */
export const layerWithKey = (key: string) => Layer.effect(Service, make(key));

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const secret = yield* Config.redacted("MBTA_API_KEY").pipe(
      Effect.mapError(() => new ConfigurationError()),
    );

    return yield* make(Redacted.value(secret));
  }),
);

export * as MbtaSource from "./mbta-source.ts";
