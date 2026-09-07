import { expect, it } from "@effect/vitest";
import { ConfigProvider, Effect, Exit, Layer } from "effect";
import { HttpClient } from "effect/unstable/http";
import { createServer } from "node:http";
import { serveScheduledSmoke } from "../src/scheduled-smoke.ts";

const credentials = { MBTA_API_KEY: "synthetic-key", DEVICE_KEY: "ab".repeat(32) };
const transport = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make(() => Effect.die("Unexpected upstream call")),
);
const config = (value: unknown) => ConfigProvider.layer(ConfigProvider.fromUnknown(value));

for (const value of [
  {},
  { DEVICE_KEY: credentials.DEVICE_KEY },
  { MBTA_API_KEY: credentials.MBTA_API_KEY },
  { ...credentials, DEVICE_KEY: "invalid" },
  { ...credentials, MBTA_API_KEY: "" },
]) {
  it.effect(`fails closed before listener acquisition: ${Object.keys(value).join(",")}`, () =>
    Effect.gen(function* () {
      let opened = false;
      const result = yield* serveScheduledSmoke(transport, 0, () => {
        opened = true;
        return createServer();
      }).pipe(Effect.scoped, Effect.provide(config(value)), Effect.exit);
      expect(Exit.isFailure(result)).toBe(true);
      expect(opened).toBe(false);
    }),
  );
}

it.live(
  "binds only loopback and closes the listener when its scope ends without upstream calls",
  () =>
    Effect.gen(function* () {
      const server = createServer();
      yield* Effect.gen(function* () {
        yield* serveScheduledSmoke(transport, 0, () => server);
        const address = server.address();
        expect(address).toMatchObject({ address: "127.0.0.1" });
        expect(server.listening).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(config(credentials)));
      expect(server.listening).toBe(false);
    }),
);
