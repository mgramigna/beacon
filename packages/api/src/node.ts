import { NodeHttpServer } from "@effect/platform-node";
import { Config, Effect, Layer, Schema } from "effect";
import { HttpRouter } from "effect/unstable/http";
import { createServer, type IncomingMessage } from "node:http";
import { OfflineFixtures } from "./fixtures.ts";
import { NormalizedOutcomes } from "./normalized-outcomes.ts";
import { applicationLayer } from "./web.ts";
import { Weather } from "./weather.ts";

export const portConfig = Config.schema(
  Schema.FiniteFromString.pipe(
    Schema.check(Schema.isInt(), Schema.isBetween({ minimum: 0, maximum: 65535 })),
  ),
  "PORT",
).pipe(Config.withDefault(3000));

/** Scoped offline listener. The returned address contains the actual ephemeral port.
 * Close the owning scope to stop accepting connections and cancel active requests.
 */
export const serve = Effect.fn("NodeServer.serve")(function* <E = never, EW = never>(
  outcomes: Layer.Layer<NormalizedOutcomes.Service, E> = OfflineFixtures.layer,
  weather: Layer.Layer<Weather.Service, EW> = Weather.available,
) {
  const port = yield* portConfig;
  // Acquire the application first so it is disposed only after the listener.
  const handler = yield* HttpRouter.toHttpEffect(applicationLayer(outcomes, undefined, weather));
  const server = createServer();
  const pendingCloses = new Set<Promise<void>>();

  const trackClose = (resource: { once(event: "close", listener: () => void): void }) => {
    const closed = new Promise<void>((resolve) => resource.once("close", resolve));
    pendingCloses.add(closed);
    void closed.then(() => pendingCloses.delete(closed));
  };

  const bodies = new Set<IncomingMessage>();

  const trackBody = (body: IncomingMessage) => {
    bodies.add(body);
    trackClose(body);
    body.once("close", () => bodies.delete(body));
  };

  server.on("connection", trackClose);
  server.on("request", trackBody);

  const adapter = yield* NodeHttpServer.make(() => server, {
    host: "127.0.0.1",
    port,
    gracefulShutdownTimeout: "1 second",
  });

  yield* adapter.serve(handler);
  // Runs before the adapter's request-scope and application finalizers. Calling
  // close makes server.listening false immediately, so the adapter would skip
  // its own completion barrier. Await both the listener and resource close events:
  // the server close callback alone can precede socket and unread-body cleanup.
  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      const closed = new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });

      server.closeAllConnections();

      // A response may already have finished while its upload remains unread.
      for (const body of bodies) body.destroy();
      await Promise.all([closed, ...pendingCloses]);
      server.off("connection", trackClose);
      server.off("request", trackBody);
    }),
  );

  return adapter.address;
});

/** Whole-server layer: acquires the listener and serves the application until
 * the owning scope closes. Entrypoints run this through Layer.launch; tests
 * build `serve` directly for address access. */
export const serverLayer = <E = never, EW = never>(
  outcomes: Layer.Layer<NormalizedOutcomes.Service, E> = OfflineFixtures.layer,
  weather: Layer.Layer<Weather.Service, EW> = Weather.available,
) =>
  Layer.effectDiscard(
    Effect.tap(serve(outcomes, weather), (address) =>
      address._tag === "TcpAddress"
        ? Effect.log(`listening on http://${address.hostname}:${address.port}/v1/snapshot`)
        : Effect.log(`listening on ${address.path}/v1/snapshot`),
    ),
  );
