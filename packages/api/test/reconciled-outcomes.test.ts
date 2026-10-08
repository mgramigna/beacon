import type { JsonObject, JsonWire } from "./helpers/json-wire.ts";
import { expect, it } from "@effect/vitest";
import { ConfigProvider, Effect, Layer } from "effect";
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
import { MbtaSource, ServiceDay } from "../src/mbta-source.ts";
import { ScheduledOutcomes } from "../src/scheduled-outcomes.ts";
import { SnapshotApi, SnapshotHandlersLive } from "../src/http.ts";
import { SnapshotApplication } from "../src/snapshot.ts";
import { Snapshot } from "../src/schema.ts";

const key = "0123456789abcdef".repeat(4);

const referenceAt = Date.parse("2030-01-15T12:00:00Z") / 1000;

const today = ServiceDay.make("2030-01-15");

const config = ConfigProvider.layer(
  ConfigProvider.fromUnknown({ DEVICE_KEY: key, MBTA_API_KEY: "synthetic-mbta-key" }),
);

const auth = DeviceAuth.layer.pipe(Layer.provide(config));

type Transport = Parameters<typeof HttpClient.make>[0];

const page = (data: JsonWire[] = [], next: string | null = null) => ({ data, links: { next } });

const reply = (request: Parameters<Transport>[0], body: JsonWire = page(), status = 200) =>
  Effect.succeed(
    HttpClientResponse.fromWeb(request, new Response(JSON.stringify(body), { status })),
  );

function record(url: URL, trip: string, at: number, attributes: JsonObject = {}) {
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
  readonly attributes?: JsonObject;
}

interface Schedule {
  readonly trip: string;
  readonly at: number;
  readonly day?: ServiceDay;
  readonly attributes?: JsonObject;
}

/**
 * ENGINE-SCENARIO ONLY: the resolution map supplies explicit dated proof that
 * the real public V3 prediction payload cannot furnish. It is a synthetic proof
 * input, never a claim about live V3 transport fields.
 */
const datedEvidence = (
  days: Readonly<Record<string, ServiceDay>>,
  fallback?: (trip: string | null) => Resolution,
) =>
  IdentityEvidence.synthetic((fact) => {
    const day = fact.identity.trip === null ? undefined : days[fact.identity.trip];

    if (day === undefined)
      return fallback?.(fact.identity.trip) ?? { _tag: "Unresolved", reason: "missing" };

    return { _tag: "Resolved", serviceDay: day };
  });

const outcomes = (transport: Transport, evidence: Layer.Layer<IdentityEvidence.Service>) =>
  ScheduledOutcomes.layer.pipe(
    Layer.provide(MbtaSource.layer),
    Layer.provide(Layer.succeed(HttpClient.HttpClient, HttpClient.make(transport))),
    Layer.provide(evidence),
    Layer.provide(config),
  );

const client = (
  transport: Transport,
  evidence: Layer.Layer<IdentityEvidence.Service>,
  credential = key,
) =>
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
        next(HttpClientRequest.setHeader(request, "authorization", `Bearer ${credential}`)),
      ),
    ]),
  );

const transportFor = (
  predictions: ReadonlyArray<Prediction>,
  schedules: ReadonlyArray<Schedule>,
) => {
  const transport: Transport = (request, url) => {
    if (url.pathname === "/predictions")
      return reply(request, page(predictions.map((p) => record(url, p.trip, p.at, p.attributes))));
    const day = url.searchParams.get("filter[date]");

    return reply(
      request,
      page(
        schedules.flatMap((s) =>
          (s.day ?? today) === day ? [record(url, s.trip, s.at, s.attributes)] : [],
        ),
      ),
    );
  };

  return transport;
};

const snapshotWith = (predictions: ReadonlyArray<Prediction>, schedules: ReadonlyArray<Schedule>) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(referenceAt * 1000);
    const evidence = datedEvidence({ "trip-65": today, "trip-b": today, "trip-gb": today });
    const api = yield* client(transportFor(predictions, schedules), evidence);

    return yield* api.snapshot.get();
  });

const service = (body: Snapshot, id: "65_inbound" | "green_b_inbound") => body.services[id];

it.effect("an established prediction wins its matching schedule", () =>
  Effect.gen(function* () {
    const body = yield* snapshotWith(
      [{ trip: "trip-65", at: referenceAt + 300 }],
      [{ trip: "trip-65", at: referenceAt + 300 }],
    );

    const result = service(body, "65_inbound");
    expect(result.state).toBe("available");
    expect(result.reasons).toEqual([]);
    expect(result.departures).toEqual([
      {
        departureAt: referenceAt + 300,
        source: "predicted",
        validatedAt: referenceAt,
        validUntil: referenceAt + 120,
        flags: [],
      },
    ]);
  }),
);

it.effect("established predictions fill individual schedule gaps without merging events", () =>
  Effect.gen(function* () {
    const body = yield* snapshotWith(
      [{ trip: "trip-65", at: referenceAt + 300 }],
      [
        { trip: "trip-65", at: referenceAt + 300 },
        { trip: "trip-b", at: referenceAt + 600 },
      ],
    );

    const result = service(body, "65_inbound");
    expect(result.state).toBe("available");
    expect(result.departures.map((d) => [d.departureAt, d.source])).toEqual([
      [referenceAt + 300, "predicted"],
      [referenceAt + 600, "scheduled"],
    ]);
    expect(result.reasons).toContain("scheduled");
    expect(result.reasons).toContain("realtime_unavailable");
  }),
);

it.effect("estimated route 65 uncertainty is reported as estimated", () =>
  Effect.gen(function* () {
    const body = yield* snapshotWith(
      [{ trip: "trip-65", at: referenceAt + 300, attributes: { departure_uncertainty: 300 } }],
      [{ trip: "trip-65", at: referenceAt + 300 }],
    );

    const result = service(body, "65_inbound");
    expect(result.departures.map((d) => d.source)).toEqual(["estimated"]);
    expect(result.reasons).toContain("estimated");
    expect(result.reasons).not.toContain("realtime_unavailable");
  }),
);

it.effect("route 65 uncertainty 301 is predicted with delayed_uncertain", () =>
  Effect.gen(function* () {
    const body = yield* snapshotWith(
      [{ trip: "trip-65", at: referenceAt + 300, attributes: { departure_uncertainty: 301 } }],
      [{ trip: "trip-65", at: referenceAt + 300 }],
    );

    const result = service(body, "65_inbound");
    expect(result.departures.map((d) => [d.source, d.flags])).toEqual([
      ["predicted", ["delayed_uncertain"]],
    ]);
  }),
);

for (const uncertainty of [null, 120, 299]) {
  it.effect(`route 65 uncertainty ${String(uncertainty)} stays predicted`, () =>
    Effect.gen(function* () {
      const body = yield* snapshotWith(
        [
          {
            trip: "trip-65",
            at: referenceAt + 300,
            attributes: uncertainty === null ? {} : { departure_uncertainty: uncertainty },
          },
        ],
        [{ trip: "trip-65", at: referenceAt + 300 }],
      );

      expect(service(body, "65_inbound").departures.map((d) => d.source)).toEqual(["predicted"]);
    }),
  );
}

it.effect("route 65 uncertainty above 301 suppresses prediction and matching schedule", () =>
  Effect.gen(function* () {
    const body = yield* snapshotWith(
      [{ trip: "trip-65", at: referenceAt + 300, attributes: { departure_uncertainty: 302 } }],
      [{ trip: "trip-65", at: referenceAt + 300 }],
    );

    const result = service(body, "65_inbound");
    expect(result.departures).toEqual([]);
    expect(result.state).toBe("empty");
    expect(result.reasons).not.toContain("scheduled");
  }),
);

it.effect("green b accepts 60, 120, 360 and missing uncertainty as predicted", () =>
  Effect.gen(function* () {
    for (const uncertainty of [60, 120, 360]) {
      const body = yield* snapshotWith(
        [
          {
            trip: "trip-gb",
            at: referenceAt + 300,
            attributes: { departure_uncertainty: uncertainty },
          },
        ],
        [{ trip: "trip-gb", at: referenceAt + 300 }],
      );

      const result = service(body, "green_b_inbound");
      expect(result.departures.map((d) => d.source)).toEqual(["predicted"]);
      expect(result.departures[0]?.flags).toEqual([]);
    }
  }),
);

it.effect("other green b uncertainty excludes the prediction but permits the schedule", () =>
  Effect.gen(function* () {
    const body = yield* snapshotWith(
      [{ trip: "trip-gb", at: referenceAt + 300, attributes: { departure_uncertainty: 480 } }],
      [{ trip: "trip-gb", at: referenceAt + 300 }],
    );

    const result = service(body, "green_b_inbound");
    expect(result.departures.map((d) => [d.source, d.departureAt])).toEqual([
      ["scheduled", referenceAt + 300],
    ]);
    expect(result.reasons).toContain("scheduled");
    expect(result.reasons).not.toContain("invalid_records");
  }),
);

for (const status of ["CANCELLED", "SKIPPED"] as const) {
  it.effect(`${status} overrides positive evidence and its matching schedule`, () =>
    Effect.gen(function* () {
      const body = yield* snapshotWith(
        [
          {
            trip: "trip-65",
            at: referenceAt + 300,
            attributes: { schedule_relationship: status },
          },
        ],
        [{ trip: "trip-65", at: referenceAt + 300 }],
      );

      const result = service(body, "65_inbound");
      expect(result.departures).toEqual([]);
      expect(result.state).toBe("empty");
      expect(result.reasons).not.toContain("scheduled");
    }),
  );
}

for (const status of ["CANCELLED", "SKIPPED"] as const) {
  for (const reverse of [false, true]) {
    it.effect(`${status} wins over positive siblings in either order (${reverse})`, () =>
      Effect.gen(function* () {
        const records: Prediction[] = [
          { trip: "trip-65", at: referenceAt + 300 },
          {
            trip: "trip-65",
            at: referenceAt + 300,
            attributes: {
              schedule_relationship: status,
              departure_time: null,
              arrival_time: null,
            },
          },
        ];

        const body = yield* snapshotWith(reverse ? records.reverse() : records, [
          { trip: "trip-65", at: referenceAt + 600 },
          { trip: "trip-b", at: referenceAt + 900 },
        ]);

        const result = service(body, "65_inbound");
        expect(result.departures.map((d) => d.departureAt)).toEqual([referenceAt + 900]);
      }),
    );
  }
}

for (const offsets of [
  [300, 600, 300],
  [600, 300, 600],
]) {
  it.effect(
    `conflicting prediction siblings cannot retain the first positive: ${offsets.join("/")}`,
    () =>
      Effect.gen(function* () {
        const body = yield* snapshotWith(
          offsets.map((offset) => ({ trip: "trip-65", at: referenceAt + offset })),
          [],
        );

        const result = service(body, "65_inbound");
        expect(result.departures).toEqual([]);
        expect(result.state).toBe("unavailable");
        expect(result.reasons).toContain("invalid_records");
      }),
  );
}

for (const offsets of [
  [300, 600, 300],
  [600, 300, 600],
  [300, 300, 600],
  [600, 600, 300],
]) {
  it.effect(`conflicting timetable duplicates stay omitted: ${offsets.join("/")}`, () =>
    Effect.gen(function* () {
      const body = yield* snapshotWith(
        [],
        [
          ...offsets.map((offset) => ({ trip: "trip-65", at: referenceAt + offset })),
          { trip: "trip-b", at: referenceAt + 900 },
        ],
      );

      const result = service(body, "65_inbound");
      expect(result.departures.map((d) => d.departureAt)).toEqual([referenceAt + 900]);
      expect(result.reasons).toContain("invalid_records");
    }),
  );
}

it.effect("explicit NO_DATA permits the scheduled fallback", () =>
  Effect.gen(function* () {
    const body = yield* snapshotWith(
      [
        {
          trip: "trip-65",
          at: referenceAt + 300,
          attributes: { schedule_relationship: "NO_DATA" },
        },
      ],
      [{ trip: "trip-65", at: referenceAt + 300 }],
    );

    const result = service(body, "65_inbound");
    expect(result.departures.map((d) => [d.source, d.departureAt])).toEqual([
      ["scheduled", referenceAt + 300],
    ]);
  }),
);

it.effect("an arrival-only established prediction excludes itself and its matching schedule", () =>
  Effect.gen(function* () {
    const body = yield* snapshotWith(
      [
        {
          trip: "trip-65",
          at: referenceAt + 300,
          attributes: { departure_time: null },
        },
      ],
      [{ trip: "trip-65", at: referenceAt + 300 }],
    );

    const result = service(body, "65_inbound");
    expect(result.departures).toEqual([]);
    expect(result.state).toBe("empty");
  }),
);

it.effect("a resolved null-time cancellation excludes its dated schedule event", () =>
  Effect.gen(function* () {
    const body = yield* snapshotWith(
      [
        {
          trip: "trip-65",
          at: referenceAt + 300,
          attributes: { schedule_relationship: "CANCELLED", departure_time: null },
        },
      ],
      [{ trip: "trip-65", at: referenceAt + 300 }],
    );

    const result = service(body, "65_inbound");
    expect(result.departures).toEqual([]);
    expect(result.state).toBe("empty");
  }),
);

it.effect("a past prediction cannot reappear at its later scheduled time", () =>
  Effect.gen(function* () {
    const body = yield* snapshotWith(
      [{ trip: "trip-65", at: referenceAt - 10 }],
      [{ trip: "trip-65", at: referenceAt + 300 }],
    );

    const result = service(body, "65_inbound");
    expect(result.departures).toEqual([]);
    expect(result.state).toBe("empty");
  }),
);

it.effect("an established ADDED prediction without a timetable match is selected", () =>
  Effect.gen(function* () {
    const body = yield* snapshotWith(
      [
        {
          trip: "trip-65",
          at: referenceAt + 300,
          attributes: { schedule_relationship: "ADDED" },
        },
      ],
      [],
    );

    const result = service(body, "65_inbound");
    expect(result.departures.map((d) => [d.source, d.departureAt])).toEqual([
      ["predicted", referenceAt + 300],
    ]);
    expect(result.state).toBe("available");
  }),
);

it.effect("a resolved prediction excludes same-key timetables on other service days", () =>
  Effect.gen(function* () {
    const body = yield* snapshotWith(
      [{ trip: "trip-b", at: referenceAt + 600 }],
      [
        { trip: "trip-b", at: referenceAt + 600 },
        { trip: "trip-b", at: referenceAt + 600, day: ServiceDay.make("2030-01-14") },
      ],
    );

    const result = service(body, "65_inbound");
    expect(result.departures).toHaveLength(1);
    expect(result.departures[0]?.source).toBe("predicted");
  }),
);

it.effect("distinct simultaneous predictions stay distinct with identity tie-breaking", () =>
  Effect.gen(function* () {
    const body = yield* snapshotWith(
      [
        { trip: "trip-65", at: referenceAt + 300 },
        { trip: "trip-b", at: referenceAt + 300 },
      ],
      [],
    );

    const result = service(body, "65_inbound");
    expect(result.departures).toHaveLength(2);
    expect(result.departures.every((d) => d.departureAt === referenceAt + 300)).toBe(true);
  }),
);

it.effect(
  "a prediction outside the 90-minute horizon is not selected and proves nothing broader",
  () =>
    Effect.gen(function* () {
      const body = yield* snapshotWith([{ trip: "trip-65", at: referenceAt + 5401 }], []);
      const result = service(body, "65_inbound");
      expect(result.departures).toEqual([]);
      expect(result.state).toBe("empty");
    }),
);

const unresolvedCases: ReadonlyArray<[string, Resolution]> = [
  ["expired", { _tag: "Unresolved", reason: "expired" }],
  ["conflict", { _tag: "Unresolved", reason: "conflict" }],
  ["ambiguous", { _tag: "Unresolved", reason: "ambiguous" }],
];

for (const [reason, resolution] of unresolvedCases) {
  it.effect(`${reason} identity evidence degrades without suppressing the schedule`, () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(referenceAt * 1000);
      const evidence = datedEvidence({}, () => resolution);

      const api = yield* client(
        transportFor(
          [{ trip: "trip-65", at: referenceAt + 300 }],
          [{ trip: "trip-65", at: referenceAt + 300 }],
        ),
        evidence,
      );

      const body = yield* api.snapshot.get();
      const result = service(body, "65_inbound");
      expect(result.departures.map((d) => d.source)).toEqual(["scheduled"]);
      expect(result.reasons).toContain("invalid_records");
      expect(result.reasons).toContain("realtime_unavailable");
      expect(result.state).toBe("available");
    }),
  );
}

it.effect("no_pickup timetable events remain excluded even with an established prediction", () =>
  Effect.gen(function* () {
    const body = yield* snapshotWith(
      [{ trip: "trip-65", at: referenceAt + 300 }],
      [
        {
          trip: "trip-65",
          at: referenceAt + 300,
          attributes: { pickup_type: 1 },
        },
      ],
    );

    const result = service(body, "65_inbound");
    expect(result.departures).toEqual([]);
    expect(result.state).toBe("empty");
  }),
);

it.effect("an arrival-only timetable row can still have a boarding prediction", () =>
  Effect.gen(function* () {
    const body = yield* snapshotWith(
      [{ trip: "trip-65", at: referenceAt + 300 }],
      [{ trip: "trip-65", at: referenceAt + 300, attributes: { departure_time: null } }],
    );

    expect(service(body, "65_inbound").departures.map((d) => d.source)).toEqual(["predicted"]);
  }),
);

it("Web composition preserves no-store and the body budget with reconciled predictions", async () => {
  const { makeWebHandler } = await import("../src/web.ts");
  // Web runs in a separate runtime without a test clock: use real-clock-relative
  // Boston service days for the synthetic dated evidence.
  const now = Math.floor(Date.now() / 1000);

  const day = ServiceDay.make(
    new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date(now * 1000)),
  );

  const web = makeWebHandler(
    outcomes(
      transportFor([{ trip: "trip-65", at: now + 300 }], [{ trip: "trip-65", at: now + 300 }]),
      datedEvidence({ "trip-65": day }),
    ),
    auth,
  );

  try {
    const response = await web.handler(
      new Request("http://localhost/v1/snapshot", {
        headers: { authorization: `Bearer ${key}` },
      }),
    );

    const text = await response.text();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(new TextEncoder().encode(text).byteLength).toBeLessThanOrEqual(8192);
    expect(JSON.parse(text).services["65_inbound"].departures[0]?.source).toBe("predicted");
  } finally {
    await web.dispose();
  }
});
