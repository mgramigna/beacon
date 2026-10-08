import { Effect, Layer } from "effect";
import { DeviceAuth } from "./auth.ts";
import { Pipeline } from "./pipeline.ts";
// Hosting root owns this Web runtime and its disposal; this is not a service constructor.
// oxlint-disable-next-line anti-slop-effect/no-service-constructor-imports
import { makeWebHandler } from "./web.ts";

/** Vercel Functions hosting entrypoint: the Web Standard `fetch` export.
 * Vercel's Node.js runtime detects this `index` module by name and routes
 * requests to the exported handler — no listener, no port. A hosted listener
 * cannot work: Vercel's runtime captures `listen()` calls to re-bind servers
 * on an internal port, and the discarded callback is exactly what the Effect
 * adapter needs to resolve before attaching request handling. The application
 * layer builds on the first request and stays alive across warm requests,
 * preserving instance-local refresh coordination. `BEACON_MODE` and credential
 * Config resolve during that build; invalid or missing values fail closed and
 * every request rejects. Local development and the `start` scripts use the
 * listener entrypoint in `src/server.ts` instead. */
const outcomes = Layer.unwrap(
  Pipeline.modeConfig.pipe(
    Effect.tap((mode) => Effect.log(Pipeline.modeDescription(mode))),
    Effect.map(Pipeline.modeOutcomes),
  ),
);

// The hosting root owns the runtime; web.ts supplies the application layer.
const weather = Layer.unwrap(Pipeline.modeConfig.pipe(Effect.map(Pipeline.modeWeather)));

const web = makeWebHandler(
  { outcomes, auth: DeviceAuth.layer, weather },
  {
    disableLogger: false,
  },
);

export const fetch = web.handler;

export const dispose = web.dispose;
