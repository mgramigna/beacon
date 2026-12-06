import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import { Effect, Layer } from "effect";
import Api from "./infra/worker.ts";

export default Alchemy.Stack(
  "beacon",
  {
    providers: Cloudflare.providers(),
    state: Layer.unwrap(
      Effect.gen(function* () {
        const { dev } = yield* Alchemy.AlchemyContext;

        return dev
          ? Alchemy.localState()
          : Cloudflare.state({ workerName: "alchemy-state-store-beacon" });
      }),
    ),
  },
  Effect.gen(function* () {
    const { dev } = yield* Alchemy.AlchemyContext;
    const stage = yield* Alchemy.Stage;

    if (!dev && stage !== "prod")
      return yield* Effect.die("Live deployments must use --stage prod.");

    const api = yield* Api;

    return { url: api.url };
  }),
);
