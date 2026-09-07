import { Clock, Effect, Layer, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/unstable/http";
import { IdentityEvidence } from "./identity-evidence.ts";
import { ServiceDay } from "./mbta-source.ts";

const zone = "America/New_York";

/** Fixed services keyed by the boarding stop the adapter filters on. */
const services: Record<string, { readonly route: string; readonly direction: number }> = {
  "70120": { route: "Green-B", direction: 1 },
  "70121": { route: "Green-B", direction: 0 },
  "1272": { route: "65", direction: 1 },
};

const bostonZoneOffset = (atMs: number): string => {
  const part = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longOffset" })
    .formatToParts(atMs)
    .find((part) => part.type === "timeZoneName")?.value;
  return part === undefined || part === "GMT" ? "+00:00" : part.replace("GMT", "");
};

/** Boston calendar date label of an instant. */
const bostonDay = (atMs: number): string => {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(atMs);
  const value = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value ?? "";
  return `${value("year")}-${value("month")}-${value("day")}`;
};

const iso = (atMs: number) => new Date(atMs).toISOString();

interface ScheduleEvent {
  readonly trip: string;
  readonly stopSequence: number;
  readonly departureAtMs: number;
}

/** Deterministic full-service-day coverage for one service and day label:
 * departures every ten minutes from 04:30 local through 02:10 the next
 * calendar day, mirroring real full-day timetable scope. Trip identifiers
 * embed the day so the engine-scenario evidence provider can date them
 * without guessing from clocks or timestamps. */
const scheduleEvents = (stop: string, day: string): ReadonlyArray<ScheduleEvent> => {
  const offset = bostonZoneOffset(Date.parse(`${day}T12:00:00Z`));
  const start = Date.parse(`${day}T04:30:00${offset}`);
  const events: ScheduleEvent[] = [];
  for (let index = 0; index <= 130; index++) {
    events.push({
      trip: `trip-${day}-${index}`,
      stopSequence: index,
      departureAtMs: start + index * 600_000,
    });
  }
  return events;
};

const relationships = (route: string, stop: string, trip: string) => ({
  route: { data: { type: "route", id: route } },
  stop: { data: { type: "stop", id: stop } },
  trip: { data: { type: "trip", id: trip } },
});

/** Timetable page for one explicit service day: constant per day, so the
 * page carries a day-derived Last-Modified and revalidates with a 304. */
const timetablePage = (route: string, direction: number, stop: string, day: string) => ({
  data: scheduleEvents(stop, day).map((event) => ({
    id: `sched-${event.trip}`,
    type: "schedule",
    attributes: {
      direction_id: direction,
      stop_sequence: event.stopSequence,
      arrival_time: iso(event.departureAtMs - 30_000),
      departure_time: iso(event.departureAtMs),
    },
    relationships: relationships(route, stop, event.trip),
  })),
  links: { next: null },
});

const timetableLastModified = (day: string) =>
  new Date(Date.parse(`${day}T04:00:00Z`)).toUTCString();

/** Prediction page relative to the request instant: predicted departures
 * slightly ahead of matching scheduled events for the Boston service day
 * containing `nowMs`. Like real V3 predictions, these records carry no
 * service-day proof — the identity-evidence layer decides. */
const predictionPage = (route: string, direction: number, stop: string, nowMs: number) => {
  const day = bostonDay(nowMs);
  const upcoming = scheduleEvents(stop, day)
    .filter((event) => event.departureAtMs >= nowMs + 120_000)
    .filter((event) => event.departureAtMs <= nowMs + 4_500_000)
    .slice(0, 3);
  return {
    data: upcoming.map((event) => ({
      id: `pred-${event.trip}`,
      type: "prediction",
      attributes: {
        direction_id: direction,
        stop_sequence: event.stopSequence,
        arrival_time: iso(event.departureAtMs - 90_000),
        departure_time: iso(event.departureAtMs - 60_000),
      },
      relationships: relationships(route, stop, event.trip),
    })),
    links: { next: null },
  };
};

/** Pure responder over the pinned adapter request shape. Schedules answer
 * exact If-Modified-Since validators with a 304; predictions have no
 * representation validator, so every traversal re-reads fresh content. */
export const respond = (
  request: HttpClientRequest.HttpClientRequest,
  url: URL,
  nowMs: number,
): Response => {
  const stop = url.searchParams.get("filter[stop]") ?? "";
  const service = services[stop];
  if (service === undefined) return new Response(null, { status: 404 });
  const day = url.searchParams.get("filter[date]");
  if (day === null) {
    const body = predictionPage(service.route, service.direction, stop, nowMs);
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }
  const lastModified = timetableLastModified(day);
  if (request.headers["if-modified-since"] === lastModified)
    return new Response(null, { status: 304 });
  const body = timetablePage(service.route, service.direction, stop, day);
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json", "last-modified": lastModified },
  });
};

/** Clock-relative transport: reads the runtime clock (TestClock in tests), so
 * dev fixtures stay realistic at any time and automated tests stay
 * deterministic. No external MBTA network is ever contacted. */
export const transport = (request: HttpClientRequest.HttpClientRequest, url: URL) =>
  Effect.map(Clock.currentTimeMillis, (nowMs) =>
    HttpClientResponse.fromWeb(request, respond(request, url, nowMs)),
  );

export const layer = Layer.succeed(HttpClient.HttpClient, HttpClient.make(transport));

const tripDay = /^trip-(\d{4}-\d{2}-\d{2})-\d+$/;
const decodeDay = Schema.decodeSync(ServiceDay);

/**
 * ENGINE-SCENARIO-ONLY dated evidence: resolves a prediction's service day
 * from the synthetic fixture trip identifier. This is a synthetic proof
 * input for offline demonstration of prediction rules; it is never a claim
 * that live V3 payloads carry service-day evidence.
 */
export const engineEvidence = IdentityEvidence.synthetic((fact) => {
  const match = fact.identity.trip === null ? null : tripDay.exec(fact.identity.trip);
  if (match === null || !Schema.is(ServiceDay)(match[1]))
    return { _tag: "Unresolved", reason: "missing" } as const;
  return { _tag: "Resolved", serviceDay: decodeDay(match[1]) } as const;
});

export * as FixtureTransport from "./source-fixtures.ts";
