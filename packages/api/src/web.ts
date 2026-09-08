import { Layer } from "effect";
import { HttpRouter, HttpServer } from "effect/unstable/http";
import { HttpApiBuilder, HttpApiSwagger } from "effect/unstable/httpapi";
import { DeviceAuth } from "./auth.ts";
import { SnapshotApi, SnapshotHandlersLive } from "./http.ts";
import { NormalizedOutcomes } from "./normalized-outcomes.ts";
import { SnapshotApplication } from "./snapshot.ts";

/** Offline composition only: callers must explicitly supply outcomes and configuration.
 * Finish requests and consume/cancel their bodies before awaiting dispose().
 */
export const applicationLayer = <E>(
  outcomes: Layer.Layer<NormalizedOutcomes.Service, E>,
  auth: typeof DeviceAuth.layer = DeviceAuth.layer,
) => {
  const snapshot = SnapshotApplication.layer.pipe(Layer.provide(outcomes));
  const handlers = SnapshotHandlersLive.pipe(Layer.provide(snapshot), Layer.provide(auth));
  const application = HttpApiBuilder.layer(SnapshotApi, { openapiPath: "/openapi.json" }).pipe(
    Layer.merge(HttpApiSwagger.layer(SnapshotApi, { path: "/docs" })),
    Layer.provide(handlers),
    Layer.provide(HttpServer.layerServices),
  );
  return application;
};

export const makeWebHandler = <E>(
  outcomes: Layer.Layer<NormalizedOutcomes.Service, E>,
  auth: typeof DeviceAuth.layer = DeviceAuth.layer,
  options: { readonly disableLogger?: boolean | undefined } = {},
) =>
  HttpRouter.toWebHandler(applicationLayer(outcomes, auth), {
    // Quiet by default for tests; hosting entrypoints enable request logging.
    disableLogger: options.disableLogger ?? true,
  });
