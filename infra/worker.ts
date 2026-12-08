import * as Cloudflare from "@alchemy.run/cloudflare";
import { Effect } from "effect";
import { HttpRouter } from "effect/http";
import { DeviceAuth } from "../packages/api/src/auth.ts";
import { Pipeline } from "../packages/api/src/pipeline.ts";
import { applicationLayer } from "../packages/api/src/web.ts";

/** Cloudflare Worker hosting the snapshot API.
 *
 * Construction runs at deploy/plan time and again when an isolate boots.
 * Every `Config` read here — `BEACON_MODE`, `DEVICE_KEY`, and in live mode the
 * MBTA and NWS settings read while the application layer builds — is bound to
 * the Worker as a secret at deploy time and resolved from that binding at
 * runtime. Missing or invalid values fail the deploy closed.
 *
 * The application layer builds once per isolate and stays alive across
 * requests, preserving instance-local refresh coordination and the device
 * allowance. Isolates are independent: parallel isolates and cold starts may
 * duplicate upstream acquisition and each hold their own allowance.
 */
export default Cloudflare.Worker(
  "BeaconApi",
  {
    main: import.meta.url,
    // Stable name so the Worker keeps https://beacon-api.<account-subdomain>.workers.dev across deploys.
    name: "beacon-api",
    dev: { port: 3000, strictPort: true },
  },
  Effect.gen(function* () {
    const mode = yield* Pipeline.modeConfig;
    yield* Effect.log(Pipeline.modeDescription(mode));

    return {
      fetch: yield* HttpRouter.toHttpEffect(
        applicationLayer({
          outcomes: Pipeline.modeOutcomes(mode),
          weather: Pipeline.modeWeather(mode),
          auth: DeviceAuth.layer,
        }),
        // Redacted configuration failures abort the deploy or isolate boot.
      ).pipe(Effect.orDie),
    };
  }),
);
