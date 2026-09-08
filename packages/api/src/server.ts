import { NodeRuntime } from "@effect/platform-node";
import { Effect, Layer } from "effect";
import { serverLayer } from "./node.ts";
import { Pipeline } from "./pipeline.ts";

/** Server entrypoint shared by local development and production hosting:
 * Vercel's Node.js runtime detects this `server` module and routes HTTP
 * traffic to the listener. BEACON_MODE selects the composition: fixture
 * (default, offline, no MBTA key), engine (labeled synthetic dated-evidence
 * scenario), or live (explicit opt-in; missing or invalid MBTA_API_KEY or
 * DEVICE_KEY fails closed before the listener opens). Credentials are never
 * logged. A local HTTP listener is not production HTTPS and must not be
 * exposed to an untrusted network. */
Effect.gen(function* () {
  const mode = yield* Pipeline.modeConfig;
  yield* Effect.log(
    mode === "live"
      ? "Live MBTA API (BEACON_MODE=live)"
      : mode === "engine"
        ? "Engine-scenario fixture API (synthetic dated evidence, not live V3)"
        : "Offline fixture API (real pipeline, no MBTA access)",
  );
  return yield* Layer.launch(serverLayer(Pipeline.modeOutcomes(mode)));
}).pipe(NodeRuntime.runMain);
