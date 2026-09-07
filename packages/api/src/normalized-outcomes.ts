import { Context, Effect } from "effect";
import { ServiceOutcomes, SnapshotUnavailable } from "./schema.ts";

/** Adapters supply already-normalized outcomes; selection and fallback are not implemented here. */
export interface Interface {
  readonly acquire: () => Effect.Effect<ServiceOutcomes, SnapshotUnavailable>;
}

export class Service extends Context.Service<Service, Interface>()("beacon/NormalizedOutcomes") {}

export * as NormalizedOutcomes from "./normalized-outcomes.ts";
