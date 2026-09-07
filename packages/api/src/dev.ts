import { NodeRuntime } from "@effect/platform-node";
import { Effect } from "effect";
import { serve } from "./node.ts";

Effect.gen(function* () {
  const address = yield* serve();
  if (address._tag === "TcpAddress") {
    yield* Effect.log(`Offline fixture API: http://${address.hostname}:${address.port}`);
  }
  return yield* Effect.never;
}).pipe(Effect.scoped, NodeRuntime.runMain);
