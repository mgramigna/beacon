import { Effect } from "effect";
import {
  HttpApi,
  HttpApiBuilder,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiSchema,
} from "effect/unstable/httpapi";
import { DeviceAuth } from "./auth.ts";
import { RequestAllowance } from "./protection.ts";
import { Snapshot, SnapshotUnavailable } from "./schema.ts";
import { SnapshotApplication } from "./snapshot.ts";

export const SnapshotApi = HttpApi.make("beacon").add(
  HttpApiGroup.make("snapshot").add(
    HttpApiEndpoint.get("get", "/v1/snapshot", {
      success: Snapshot,
      error: [SnapshotUnavailable.pipe(HttpApiSchema.status(500)), RequestAllowance.response],
    }).middleware(DeviceAuth.Service),
  ),
);

export const SnapshotHandlersLive = HttpApiBuilder.group(SnapshotApi, "snapshot", (handlers) =>
  Effect.gen(function* () {
    const service = yield* SnapshotApplication.Service;
    return handlers.handle(
      "get",
      Effect.fn("SnapshotHttp.get")(function* () {
        return yield* service.get();
      }),
    );
  }),
);
