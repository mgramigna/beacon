import { expect, it } from "@effect/vitest";
import { ConfigProvider, Effect, Exit, Layer, Schema, Scope } from "effect";
import { TestClock } from "effect/testing";
import * as http from "node:http";
import { connect } from "node:net";
import { vi } from "vitest";
import { HttpClient } from "effect/unstable/http";
import { OfflineFixtures } from "./helpers/fixtures.ts";
import { serve } from "./helpers/application.ts";
import { NormalizedOutcomes } from "../src/normalized-outcomes.ts";
import { Pipeline } from "../src/pipeline.ts";
import { Snapshot } from "../src/schema.ts";
import { FixtureTransport } from "../src/demo/mbta.ts";

const key = "0123456789abcdef".repeat(4);

interface ConfigOverrides {
  readonly PORT?: string;
  readonly DEVICE_KEY?: string | undefined;
  readonly MBTA_API_KEY?: string;
}

const config = (values: ConfigOverrides = {}) =>
  ConfigProvider.layer(ConfigProvider.fromUnknown({ PORT: "0", DEVICE_KEY: key, ...values }));

const start = Effect.gen(function* () {
  const address = yield* serve();

  if (address._tag !== "TcpAddress") return yield* Effect.die("Expected a TCP listener");
  expect(address.hostname).toBe("127.0.0.1");
  expect(address.port).toBeGreaterThan(0);

  return { port: address.port, url: `http://127.0.0.1:${address.port}/v1/snapshot` };
});

// Every request either drains or cancels its body before the listener scope closes.
const request = (url: string, authenticated: boolean, cancel = false) =>
  Effect.tryPromise(async () => {
    const response = await fetch(url, {
      headers: authenticated ? { authorization: `Bearer ${key}` } : {},
    });

    try {
      return {
        status: response.status,
        cacheControl: response.headers.get("cache-control"),
        body: cancel ? undefined : await response.json(),
      };
    } finally {
      if (!response.bodyUsed) await response.body?.cancel();
    }
  });

it.effect("selects offline fixtures at the final reference rather than preparation time", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(1894708800000);
    const outcomes = yield* NormalizedOutcomes.Service;
    const prepared = yield* outcomes.prepare();
    yield* TestClock.adjust("1 hour");

    for (const referenceAt of [1894712400, 1894716000]) {
      const selected = prepared.select(referenceAt);
      expect(selected.green_b_inbound.departures[0]).toEqual({
        source: "predicted",
        departureAt: referenceAt + 300,
        validatedAt: referenceAt,
        validUntil: referenceAt + 60,
        flags: [],
      });
      expect(prepared.select(referenceAt)).toEqual(selected);
    }
  }).pipe(Effect.provide(OfflineFixtures.layer)),
);

it.effect("serves authenticated offline fixtures on loopback even with an MBTA key", () =>
  Effect.gen(function* () {
    const instant = 1894708800;
    yield* TestClock.setTime(instant * 1000);
    const { url } = yield* start;
    const unauthorized = yield* request(url, false);
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.cacheControl).toBe("no-store");
    expect(JSON.stringify(unauthorized.body)).not.toContain("departures");

    for (const now of [instant, instant + 3600]) {
      yield* TestClock.setTime(now * 1000);
      const response = yield* request(url, true);
      expect(response.status).toBe(200);
      expect(response.cacheControl).toBe("no-store");
      const snapshot = yield* Schema.decodeUnknownEffect(Snapshot)(response.body);
      expect(snapshot.clock.referenceAt).toBe(now);
      expect(snapshot.services).toEqual({
        green_b_inbound: {
          state: "available",
          reasons: [],
          departures: [
            {
              source: "predicted",
              departureAt: now + 300,
              validatedAt: now,
              validUntil: now + 60,
              flags: [],
            },
          ],
        },
        green_b_outbound: { state: "empty", reasons: [], departures: [] },
        "65_inbound": { state: "unavailable", reasons: ["realtime_unavailable"], departures: [] },
      });
    }
  }).pipe(Effect.scoped, Effect.provide(config({ MBTA_API_KEY: "must-not-enable-live-data" }))),
);

it.effect(
  "closes the listener after consumed/cancelled responses and restarts on the same port",
  () =>
    Effect.gen(function* () {
      const first = yield* Effect.gen(function* () {
        const listener = yield* start;
        expect((yield* request(listener.url, true)).status).toBe(200);
        expect((yield* request(listener.url, true, true)).status).toBe(200);

        return listener;
      }).pipe(Effect.scoped, Effect.provide(config()));

      yield* Effect.gen(function* () {
        const second = yield* start;
        expect(second.port).toBe(first.port);
        expect((yield* request(second.url, true)).status).toBe(200);
      }).pipe(Effect.scoped, Effect.provide(config({ PORT: String(first.port) })));
    }),
);

it.effect("cleans up an incomplete upload before disposing the application", () =>
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const events: string[] = [];
    const spy = vi.spyOn(http.Server.prototype, "listen");
    yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()));

    const outcomes = OfflineFixtures.layer.pipe(
      Layer.provide(
        Layer.effectDiscard(
          Effect.addFinalizer(() => Effect.sync(() => events.push("application disposed"))),
        ),
      ),
    );

    yield* Effect.gen(function* () {
      const address = yield* serve(outcomes);

      if (address._tag !== "TcpAddress") return yield* Effect.die("Expected a TCP listener");
      const server = spy.mock.contexts.at(-1);

      if (!(server instanceof http.Server)) return yield* Effect.die("Expected a Node server");
      server.once("close", () => events.push("listener closed"));

      const received = new Promise<void>((resolve) => {
        server.once("request", (body) => {
          expect(body.complete).toBe(false);
          body.once("close", () => events.push("body closed"));
          body.socket.once("close", () => events.push("socket closed"));
          resolve();
        });
      });

      // Keep client cleanup in the outer scope: only server shutdown may end this upload.
      const socket = yield* Effect.acquireRelease(
        Effect.sync(() => connect(address.port, "127.0.0.1")),
        (socket) => Effect.sync(() => socket.destroy()),
      ).pipe(Scope.provide(scope));

      socket.on("error", () => {});
      socket.resume();
      socket.write("POST /v1/snapshot HTTP/1.1\r\nHost: localhost\r\nContent-Length: 100\r\n\r\nx");
      yield* Effect.promise(() => received);
      expect(events).toEqual([]);
    }).pipe(Effect.scoped);
    expect(events).toContain("listener closed");
    expect(events).toContain("socket closed");
    expect(events).toContain("body closed");
    expect(events.at(-1)).toBe("application disposed");
  }).pipe(Effect.scoped, Effect.provide(config())),
);

for (const port of ["-1", "65536", "1.5", "NaN", "Infinity", "not-a-port"]) {
  it.effect(`rejects invalid PORT ${port}`, () =>
    Effect.gen(function* () {
      const exit = yield* serve().pipe(Effect.scoped, Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
    }).pipe(Effect.provide(config({ PORT: port }))),
  );
}

for (const deviceKey of [undefined, "", "short", "g".repeat(64)]) {
  it.effect(`rejects invalid DEVICE_KEY ${String(deviceKey)}`, () =>
    Effect.gen(function* () {
      const error = yield* serve().pipe(Effect.scoped, Effect.flip);
      expect(error._tag).toBe("DeviceKeyConfigurationError");
    }).pipe(Effect.provide(config({ DEVICE_KEY: deviceKey }))),
  );
}

const referenceAt = Date.parse("2030-01-15T12:00:00Z") / 1000; // Boston 07:00 EST

type HttpTransport = Parameters<typeof HttpClient.make>[0];

/** Fixture transport with observable upstream call counts. */
const countingFixture = () => {
  let calls = 0;

  const counted: HttpTransport = (request, url) =>
    Effect.tap(FixtureTransport.transport(request, url), () =>
      Effect.sync(() => {
        calls++;
      }),
    );

  return {
    layer: Layer.succeed(HttpClient.HttpClient, HttpClient.make(counted)),
    calls: () => calls,
  };
};

it.effect(
  "serves the real fixture pipeline on loopback; a configured MBTA key alone stays fixture",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(referenceAt * 1000);
      const upstream = countingFixture();

      const first = yield* Effect.gen(function* () {
        const address = yield* serve(Pipeline.fixtureOutcomes(upstream.layer));

        if (address._tag !== "TcpAddress") return yield* Effect.die("Expected a TCP listener");
        const url = `http://127.0.0.1:${address.port}/v1/snapshot`;
        const unauthorized = yield* request(url, false);
        expect(unauthorized.status).toBe(401);
        expect(unauthorized.cacheControl).toBe("no-store");
        expect(upstream.calls()).toBe(0); // authentication before any source work
        const ok = yield* request(url, true);
        expect(ok.status).toBe(200);
        expect(ok.cacheControl).toBe("no-store");
        const snapshot = yield* Schema.decodeUnknownEffect(Snapshot)(ok.body);
        expect(snapshot.clock).toEqual({ referenceAt, utcOffsetSeconds: -18000 });

        // The evidence gate stays closed for V3-shaped fixture predictions:
        // scheduled fallback is served and honestly labeled.
        for (const outcome of Object.values(snapshot.services)) {
          expect(outcome.state).toBe("available");

          for (const departure of outcome.departures) expect(departure.source).toBe("scheduled");
        }

        const cold = upstream.calls();
        expect(cold).toBe(12); // 3 prediction scopes + 9 dated timetable scopes
        const warm = yield* request(url, true);
        expect(warm.status).toBe(200);
        expect(upstream.calls()).toBe(cold); // nothing due within the refresh ages

        return address.port;
      }).pipe(Effect.scoped, Effect.provide(config({ MBTA_API_KEY: "present-but-ignored" })));

      // An explicit MBTA key never switches the default fixture mode, and the
      // listener restarts cleanly on the same port with fresh application state.
      yield* Effect.gen(function* () {
        const address = yield* serve(Pipeline.fixtureOutcomes(upstream.layer));

        if (address._tag !== "TcpAddress") return yield* Effect.die("Expected a TCP listener");
        expect(address.port).toBe(first);
        expect((yield* request(`http://127.0.0.1:${address.port}/v1/snapshot`, true)).status).toBe(
          200,
        );
        expect(upstream.calls()).toBe(24); // the new instance cold-refreshes again
      }).pipe(
        Effect.scoped,
        Effect.provide(config({ PORT: String(first), MBTA_API_KEY: "present-but-ignored" })),
      );
    }),
);

it.effect("explicit live mode serves the real Config-backed adapter offline", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(referenceAt * 1000);
    const upstream = countingFixture();
    yield* Effect.gen(function* () {
      const address = yield* serve(Pipeline.liveOutcomes(upstream.layer));

      if (address._tag !== "TcpAddress") return yield* Effect.die("Expected a TCP listener");
      const url = `http://127.0.0.1:${address.port}/v1/snapshot`;
      const ok = yield* request(url, true);
      expect(ok.status).toBe(200);
      const snapshot = yield* Schema.decodeUnknownEffect(Snapshot)(ok.body);
      expect(snapshot.clock.referenceAt).toBe(referenceAt);
      expect(upstream.calls()).toBe(13); // 12 V3 scopes plus the public dated-evidence feed
    }).pipe(Effect.scoped, Effect.provide(config({ MBTA_API_KEY: "synthetic-mbta-key" })));
  }),
);

it.effect("live mode fails closed before opening the listener when MBTA_API_KEY is missing", () =>
  Effect.gen(function* () {
    const spy = vi.spyOn(http.Server.prototype, "listen");
    yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()));

    const noUpstream = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("no upstream during configuration")),
    );

    const error = yield* serve(Pipeline.liveOutcomes(noUpstream)).pipe(Effect.scoped, Effect.flip);
    expect(error._tag).toBe("MbtaSource.ConfigurationError");
    expect(spy.mock.calls).toHaveLength(0);
  }).pipe(Effect.provide(config())),
);

for (const mbtaKey of ["", "   ", "ключ"] as const) {
  it.effect(`live mode fails closed for invalid MBTA_API_KEY (${JSON.stringify(mbtaKey)})`, () =>
    Effect.gen(function* () {
      const noUpstream = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die("no upstream during configuration")),
      );

      const error = yield* serve(Pipeline.liveOutcomes(noUpstream)).pipe(
        Effect.scoped,
        Effect.flip,
      );

      expect(error._tag).toBe("MbtaSource.ConfigurationError");
    }).pipe(Effect.provide(config({ MBTA_API_KEY: mbtaKey }))),
  );
}
