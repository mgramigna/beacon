import { expect, it } from "@effect/vitest";
import { ConfigProvider, Effect, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import { HttpClientRequest, HttpServer } from "effect/unstable/http";
import { HttpApiMiddleware, HttpApiTest } from "effect/unstable/httpapi";
import { DeviceAuth } from "../src/auth.ts";
import { SnapshotApi, SnapshotHandlersLive } from "../src/http.ts";
import { NormalizedOutcomes } from "../src/normalized-outcomes.ts";
import { ServiceOutcomes } from "../src/schema.ts";
import { SnapshotApplication } from "../src/snapshot.ts";
import { makeWebHandler } from "../src/web.ts";
import { NormalizedOutcomesFixture } from "./helpers/normalized-outcomes.ts";

const key = "0123456789abcdef".repeat(4);

const referenceAt = 1894708800; // 2030-01-15T12:00:00Z

const empty: ServiceOutcomes = {
  green_b_inbound: { state: "empty", reasons: [], departures: [] },
  green_b_outbound: { state: "empty", reasons: [], departures: [] },
  "65_inbound": { state: "empty", reasons: [], departures: [] },
};

const auth = DeviceAuth.layer.pipe(
  Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ DEVICE_KEY: key }))),
);

const handlers = SnapshotHandlersLive.pipe(
  Layer.provide(SnapshotApplication.layer),
  Layer.provide(auth),
);

const clientWithCredential = (credential: string | undefined) =>
  HttpApiTest.groups(SnapshotApi, ["snapshot"]).pipe(
    Effect.provide([
      handlers,
      auth,
      HttpServer.layerServices,
      HttpApiMiddleware.layerClient(DeviceAuth.Service, ({ request, next }) =>
        next(
          credential === undefined
            ? request
            : HttpClientRequest.setHeader(request, "authorization", credential),
        ),
      ),
    ]),
  );

const client = clientWithCredential(`Bearer ${key}`);

const statusOf = (response: { status: number; headers: Record<string, string> }) => ({
  status: response.status,
  retryAfter: response.headers["retry-after"],
});

it.effect("serves a four-request burst, then rejects excess with 429 and no transit work", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(referenceAt * 1000);
    const api = yield* client;

    for (let i = 0; i < 4; i++) {
      const response = yield* api.snapshot.get({ responseMode: "response-only" });
      expect(response.status).toBe(200);
    }

    const fixture = yield* NormalizedOutcomesFixture.TestService;
    expect(yield* fixture.calls()).toBe(4);
    const excess = yield* api.snapshot.get({ responseMode: "response-only" });
    expect(statusOf(excess)).toEqual({ status: 429, retryAfter: "15" });
    const text = yield* excess.text;
    expect(text).toBe("");
    expect(text).not.toContain("departures");
    // The rejected request consumed no outcome acquisition or upstream work.
    expect(yield* fixture.calls()).toBe(4);
  }).pipe(Effect.provide(NormalizedOutcomesFixture.testLayer(empty))),
);

it.effect("refills exactly one request per 15 seconds with accurate Retry-After", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(referenceAt * 1000);
    const api = yield* client;

    for (let i = 0; i < 4; i++) yield* api.snapshot.get({ responseMode: "response-only" });
    // Almost a full refill interval is not enough and reports the remaining wait.
    yield* TestClock.adjust(14_999);
    const early = yield* api.snapshot.get({ responseMode: "response-only" });
    expect(statusOf(early)).toEqual({ status: 429, retryAfter: "1" });
    // The exact interval grants exactly one request.
    yield* TestClock.adjust(1);
    const refilled = yield* api.snapshot.get({ responseMode: "response-only" });
    expect(refilled.status).toBe(200);
    // The refill is exhausted again immediately.
    const again = yield* api.snapshot.get({ responseMode: "response-only" });
    expect(statusOf(again)).toEqual({ status: 429, retryAfter: "15" });
  }).pipe(Effect.provide(NormalizedOutcomesFixture.testLayer(empty))),
);

it.effect("concurrent authenticated requests share one allowance", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(referenceAt * 1000);
    const api = yield* client;

    const fibers = yield* Effect.all(
      Array.from({ length: 6 }, () =>
        Effect.forkChild(api.snapshot.get({ responseMode: "response-only" })),
      ),
    );

    const responses = yield* Effect.all(fibers.map(Fiber.join));
    const granted = responses.filter((response) => response.status === 200);
    const rejected = responses.filter((response) => response.status === 429);
    expect(granted).toHaveLength(4);

    for (const response of rejected) {
      expect(statusOf(response)).toEqual({ status: 429, retryAfter: "15" });
    }

    expect(yield* (yield* NormalizedOutcomesFixture.TestService).calls()).toBe(4);
  }).pipe(Effect.provide(NormalizedOutcomesFixture.testLayer(empty))),
);

it.effect("unauthorized requests stay 401 without consuming the allowance or accessing data", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(referenceAt * 1000);
    const fixture = yield* NormalizedOutcomesFixture.TestService;
    expect(yield* fixture.calls()).toBe(0);
    const unauthorized = yield* clientWithCredential(`Bearer ${"f".repeat(64)}`);
    const denied = yield* unauthorized.snapshot.get({ responseMode: "response-only" });
    expect(denied.status).toBe(401);
    const anonymous = yield* clientWithCredential(undefined);
    const rejected = yield* anonymous.snapshot.get({ responseMode: "response-only" });
    expect(rejected.status).toBe(401);
    // Neither invalid credential consumed a token, so a full burst still fits.
    const api = yield* client;

    for (let i = 0; i < 4; i++) {
      const response = yield* api.snapshot.get({ responseMode: "response-only" });
      expect(response.status).toBe(200);
    }

    expect(yield* fixture.calls()).toBe(4);
    const excess = yield* api.snapshot.get({ responseMode: "response-only" });
    expect(excess.status).toBe(429);
    expect(yield* fixture.calls()).toBe(4);
  }).pipe(Effect.provide(NormalizedOutcomesFixture.testLayer(empty))),
);

it.effect("independent application instances keep separate allowances", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(referenceAt * 1000);
    const first = yield* client;
    const second = yield* client;

    for (let i = 0; i < 4; i++) {
      expect((yield* first.snapshot.get({ responseMode: "response-only" })).status).toBe(200);
      expect((yield* second.snapshot.get({ responseMode: "response-only" })).status).toBe(200);
    }

    // Each instance exhausted only its own allowance.
    expect((yield* first.snapshot.get({ responseMode: "response-only" })).status).toBe(429);
    expect((yield* second.snapshot.get({ responseMode: "response-only" })).status).toBe(429);
    expect(yield* (yield* NormalizedOutcomesFixture.TestService).calls()).toBe(8);
  }).pipe(Effect.provide(NormalizedOutcomesFixture.testLayer(empty))),
);

const headers = { authorization: `Bearer ${key}` };

// HttpApiTest rc.112 omits pre-response handlers; verify 429 no-store in the Web adapter.
it("Web adapter keeps no-store on the rejection", async () => {
  const outcomes = Layer.succeed(NormalizedOutcomes.Service, {
    prepare: () => Effect.succeed({ select: () => empty, commit: () => Effect.void }),
  });

  const web = makeWebHandler(outcomes, auth);

  try {
    for (let i = 0; i < 4; i++) {
      const response = await web.handler(new Request("http://localhost/v1/snapshot", { headers }));
      expect(response.status).toBe(200);
      await response.text();
    }

    const excess = await web.handler(new Request("http://localhost/v1/snapshot", { headers }));
    expect(excess.status).toBe(429);
    expect(excess.headers.get("retry-after")).toBe("15");
    expect(excess.headers.get("cache-control")).toBe("no-store");
    expect(await excess.text()).toBe("");
  } finally {
    await web.dispose();
  }
});
