import { NodeRuntime } from "@effect/platform-node";
import { Effect } from "effect";
import { serve } from "./node.ts";
import { Pipeline } from "./pipeline.ts";

/** Development entrypoint. BEACON_MODE selects the composition: fixture
 * (default, offline, no MBTA key), engine (labeled synthetic dated-evidence
 * scenario), or live (explicit opt-in; missing or invalid MBTA_API_KEY or
 * DEVICE_KEY fails closed before the listener opens). Credentials are never
 * logged. A local HTTP listener is not production HTTPS and must not be
 * exposed to an untrusted network. */
Effect.gen(function* () {
  const mode = yield* Pipeline.modeConfig;
  const address = yield* serve(Pipeline.modeOutcomes(mode));
  if (address._tag === "TcpAddress") {
    yield* Effect.log(
      mode === "live"
        ? `Live MBTA API (BEACON_MODE=live) on http://${address.hostname}:${address.port}/v1/snapshot`
        : mode === "engine"
          ? `Engine-scenario fixture API (synthetic dated evidence, not live V3) on http://${address.hostname}:${address.port}/v1/snapshot`
          : `Offline fixture API (real pipeline, no MBTA access) on http://${address.hostname}:${address.port}/v1/snapshot`,
    );
  }
  return yield* Effect.never;
}).pipe(Effect.scoped, NodeRuntime.runMain);
