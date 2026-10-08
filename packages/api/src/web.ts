import { Layer } from "effect";
import { HttpRouter, HttpServer } from "effect/unstable/http";
import { HttpApiBuilder, HttpApiSwagger } from "effect/unstable/httpapi";
import { DeviceAuth } from "./auth.ts";
import { SnapshotApi, SnapshotHandlersLive } from "./http.ts";
import { NormalizedOutcomes } from "./normalized-outcomes.ts";
import { SnapshotApplication } from "./snapshot.ts";
import { Weather } from "./weather.ts";

/** Application composition: callers explicitly supply outcomes and configuration.
 * Hosting roots choose their runtime adapter and own its lifecycle.
 */
export const applicationLayer = <E, EW = never>(
  outcomes: Layer.Layer<NormalizedOutcomes.Service, E>,
  auth: typeof DeviceAuth.layer = DeviceAuth.layer,
  weather: Layer.Layer<Weather.Service, EW> = Weather.available,
) => {
  const snapshot = SnapshotApplication.layerWithWeather.pipe(
    Layer.provide(outcomes),
    Layer.provide(weather),
  );

  const handlers = SnapshotHandlersLive.pipe(Layer.provide(snapshot), Layer.provide(auth));

  const application = HttpApiBuilder.layer(SnapshotApi, { openapiPath: "/openapi.json" }).pipe(
    Layer.merge(HttpApiSwagger.layer(SnapshotApi, { path: "/docs" })),
    Layer.provide(handlers),
    Layer.provide(HttpServer.layerServices),
  );

  return application;
};

/** Offline/test convenience adapter, preserving the public handler/dispose API.
 * Finish requests and consume/cancel their bodies before awaiting dispose().
 */
export const makeWebHandler = <E, EW = never>(
  outcomes: Layer.Layer<NormalizedOutcomes.Service, E>,
  auth: typeof DeviceAuth.layer = DeviceAuth.layer,
  options: { readonly disableLogger?: boolean | undefined } = {},
  weather: Layer.Layer<Weather.Service, EW> = Weather.available,
) =>
  HttpRouter.toWebHandler(applicationLayer(outcomes, auth, weather), {
    // Quiet by default for tests; hosting entrypoints enable request logging.
    disableLogger: options.disableLogger ?? true,
  });
