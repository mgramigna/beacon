import { NodeRuntime } from "@effect/platform-node";
import { Effect, Layer } from "effect";
import { DeviceAuth } from "./auth.ts";
import { serverLayer } from "./node.ts";
import { Pipeline } from "./pipeline.ts";

/** Listener entrypoint for local development and the production `start`
 * scripts: BEACON_MODE selects the composition; fixture (default, offline, no
 * MBTA key), engine (labeled synthetic dated-evidence scenario), or live
 * (explicit opt-in; missing or invalid MBTA_API_KEY or DEVICE_KEY fails
 * closed before the listener opens). Credentials are never logged. Hosted
 * deployments use the `fetch` export in `src/index.ts` instead — Vercel's
 * runtime captures `listen()` calls to re-bind servers on an internal port,
 * which cannot carry the adapter's post-listen request wiring. A local HTTP
 * listener is not production HTTPS and must not be exposed to an untrusted
 * network. */
Effect.gen(function* () {
  const mode = yield* Pipeline.modeConfig;
  yield* Effect.log(Pipeline.modeDescription(mode));

  return yield* Layer.launch(
    serverLayer({
      outcomes: Pipeline.modeOutcomes(mode),
      weather: Pipeline.modeWeather(mode),
      auth: DeviceAuth.layer,
    }),
  );
}).pipe(NodeRuntime.runMain);
