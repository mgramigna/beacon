import { Layer } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { HttpApiBuilder, HttpApiSwagger } from "effect/http-api";
import { DeviceAuth } from "./auth.ts";
import { SnapshotApi, SnapshotHandlersLive } from "./http.ts";
import { NormalizedOutcomes } from "./normalized-outcomes.ts";
import { SnapshotApplication } from "./snapshot.ts";
import { Weather } from "./weather.ts";

/** Application composition: callers explicitly supply outcomes and configuration.
 * Hosting roots choose their runtime adapter and own its lifecycle.
 */
export interface ApplicationDependencies<E, EW> {
  readonly outcomes: Layer.Layer<NormalizedOutcomes.Service, E>;
  readonly auth: typeof DeviceAuth.layer;
  readonly weather: Layer.Layer<Weather.Service, EW>;
}

export const applicationLayer = <E, EW>({
  outcomes,
  auth,
  weather,
}: ApplicationDependencies<E, EW>) => {
  const snapshot = SnapshotApplication.layer.pipe(Layer.provide(outcomes), Layer.provide(weather));

  const handlers = SnapshotHandlersLive.pipe(Layer.provide(snapshot), Layer.provide(auth));

  const application = HttpApiBuilder.layer(SnapshotApi, { openapiPath: "/openapi.json" }).pipe(
    Layer.merge(HttpApiSwagger.layer(SnapshotApi, { path: "/docs" })),
    Layer.provide(handlers),
    Layer.provide(HttpServer.layerServices),
  );

  return application;
};

/** Shared Web adapter for tests.
 * Finish requests and consume/cancel their bodies before awaiting dispose().
 */
export const makeWebHandler = <E, EW>(dependencies: ApplicationDependencies<E, EW>) =>
  HttpRouter.toWebHandler(applicationLayer(dependencies), { disableLogger: true });
