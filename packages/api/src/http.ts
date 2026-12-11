import { Effect } from "effect";
import {
  HttpApi,
  HttpApiBuilder,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiSchema,
  OpenApi,
} from "effect/http-api";
import { DeviceAuth } from "./auth.ts";
import { RequestAllowance } from "./protection.ts";
import { Snapshot, SnapshotUnavailable } from "./schema.ts";
import { SnapshotApplication } from "./snapshot.ts";

export const SnapshotApi = HttpApi.make("beacon")
  .annotateMerge(
    OpenApi.annotations({
      title: "Beacon API",
      version: "1.0.0",
      description:
        "Authenticated combined clock, transit, and deterministic NWS weather snapshots for three fixed MBTA services near Washington Street, Boston. Transit and weather degrade independently in successful snapshots. All timestamps are integer Unix seconds, not milliseconds. Documentation routes are public; snapshot requests require a provisioned device key.",
    }),
  )
  .add(
    HttpApiGroup.make("snapshot")
      .annotate(
        OpenApi.Description,
        "A coherent server clock with independent outcomes for all three fixed transit services and weather.",
      )
      .add(
        HttpApiEndpoint.get("get", "/v1/snapshot", {
          success: Snapshot,
          error: [SnapshotUnavailable.pipe(HttpApiSchema.status(500)), RequestAllowance.response],
        })
          .annotateMerge(
            OpenApi.annotations({
              identifier: "getSnapshot",
              summary: "Get combined clock, transit, and weather snapshot",
              description: [
                "Returns up to three boarding departures per service within the next 90 minutes, at most 48 UTC-hour NWS forecast periods, and one shared server selection clock. No request parameters or body are required.",
                "Weather state is available, stale, partial, or unavailable and never changes a transit outcome. Temperatures are integer Fahrenheit; precipitation is integer percent or null when unknown. feelsLike is the optional NWS apparent temperature in integer Fahrenheit, omitted when unknown. symbol identifies rain, snow, or a mix in the hourly forecast when present. Otherwise skyCover is the optional NWS sky cover in integer percent, omitted when unknown. daylight lists the intervals within the periods' span when the sun is up at the forecast point, omitted when unknown. sourceUpdatedAt is omitted when the provider update instant is unknown. expiresAt is the exclusive display deadline.",
                "HTTP 200 can include available, empty or unavailable outcomes, including all services unavailable. Scheduled departures are timetable fallback, not live tracking. Ordinary live V3 predictions currently lack proven service-day identity and are omitted; do not present scheduled fallback as live predictions.",
                "Poll no faster than once every 15 seconds in steady state. One application instance shares an allowance of four requests, refilling one request every 15 seconds. HTTP 429 has an empty body: wait at least the Retry-After number of seconds before retrying, rather than decoding a snapshot.",
                "HTTP 401 means the device key is missing, malformed or incorrect; correct credentials rather than repeatedly retrying. HTTP 500 is a redacted whole-request failure, not a service-level unavailable state. Upstream failures normally appear as degraded HTTP 200 outcomes rather than forwarded upstream status codes.",
                "Snapshot responses and endpoint authentication/application errors carry Cache-Control: no-store. Do not persist or HTTP-cache these responses. validUntil is an exclusive source eligibility deadline, not permission to continue displaying a departed event.",
              ].join("\n\n"),
            }),
          )
          .middleware(DeviceAuth.Service),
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
