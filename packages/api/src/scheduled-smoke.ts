import { NodeHttpServer } from "@effect/platform-node";
import { Effect, Layer } from "effect";
import { HttpClient, HttpRouter } from "effect/unstable/http";
import { HttpApiBuilder } from "effect/unstable/httpapi";
import { createServer } from "node:http";
import { DeviceAuth } from "./auth.ts";
import { SnapshotApi, SnapshotHandlersLive } from "./http.ts";
import { IdentityEvidence } from "./identity-evidence.ts";
import { MbtaSource } from "./mbta-source.ts";
import { ScheduledOutcomes } from "./scheduled-outcomes.ts";
import { SnapshotApplication } from "./snapshot.ts";

/** Explicit experimental runner. Configuration is acquired before opening a socket.
 * Transport injection keeps tests offline; the caller owns this effect's scope.
 */
export const serveScheduledSmoke = (
  transport: Layer.Layer<HttpClient.HttpClient>,
  port = 8787,
  server = createServer,
) =>
  Effect.gen(function* () {
    const source = MbtaSource.layer.pipe(Layer.provide(transport));
    // Public V3 predictions carry no service-day proof; the evidence gate stays closed.
    const outcomes = ScheduledOutcomes.layer.pipe(
      Layer.provide(source),
      Layer.provide(IdentityEvidence.v3Gate),
    );
    const snapshot = SnapshotApplication.layer.pipe(Layer.provide(outcomes));
    const services = yield* Layer.build(Layer.merge(snapshot, DeviceAuth.layer));
    const application = HttpApiBuilder.layer(SnapshotApi).pipe(
      Layer.provide(SnapshotHandlersLive),
      Layer.provide(Layer.succeedContext(services)),
    );
    yield* Layer.build(
      HttpRouter.serve(application, { disableLogger: true }).pipe(
        Layer.provide(
          NodeHttpServer.layer(server, {
            host: "127.0.0.1",
            port,
            gracefulShutdownTimeout: "10 seconds",
          }),
        ),
      ),
    );
  });
