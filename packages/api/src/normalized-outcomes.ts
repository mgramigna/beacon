import { Context, Effect } from "effect";
import { ServiceOutcomes, SnapshotUnavailable } from "./schema.ts";

/** A coherent request-local view, captured after all upstream preparation completes. */
export interface Prepared {
  /** Pure selection at the supplied integer Unix second: no clock reads, I/O or state mutation. */
  readonly select: (referenceAt: number) => ServiceOutcomes;
}

/** Preparation owns upstream work; the application owns the final reference instant. */
export interface Interface {
  readonly prepare: () => Effect.Effect<Prepared, SnapshotUnavailable>;
}

export class Service extends Context.Service<Service, Interface>()("beacon/NormalizedOutcomes") {}

export * as NormalizedOutcomes from "./normalized-outcomes.ts";
