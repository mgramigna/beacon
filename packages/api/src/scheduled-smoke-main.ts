import { NodeRuntime } from "@effect/platform-node";
import { Effect } from "effect";
import { FetchHttpClient } from "effect/unstable/http";
import { serveScheduledSmoke } from "./scheduled-smoke.ts";

// NodeRuntime interrupts on SIGINT/SIGTERM; the scope disposes the HTTP server and requests.
serveScheduledSmoke(FetchHttpClient.layer).pipe(
  Effect.andThen(Effect.never),
  Effect.scoped,
  NodeRuntime.runMain,
);
