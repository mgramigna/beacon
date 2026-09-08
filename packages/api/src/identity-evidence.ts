import { Context, Effect, Layer } from "effect";
import { ServiceDay } from "./mbta-source.ts";
import type { Fact } from "./mbta-source.ts";

/**
 * Why a prediction's service day could not be established. Only an explicit,
 * bounded reason is exposed; raw evidence stays inside the provider.
 */
export type UnresolvedReason = "missing" | "ambiguous" | "conflict" | "expired";

export type Resolution =
  | { readonly _tag: "Resolved"; readonly serviceDay: ServiceDay; readonly validUntil?: number }
  | { readonly _tag: "Unresolved"; readonly reason: UnresolvedReason };

export interface Request {
  /** Service days with a matching trip/concrete-stop/sequence timetable event in
   * a validated, complete, usable timetable generation for the supported set. */
  readonly candidateDays: ReadonlyArray<ServiceDay>;
  /** Final integer reference instant (Unix seconds) of the selection. */
  readonly referenceAt: number;
}

export interface Interface {
  /** Capture a resolver over immutable evidence for a prepared request. Stateful
   * providers must implement this; static providers may use resolve directly. */
  readonly snapshot?: () => Interface["resolve"];
  /** Optional acquisition under the coordinator's shared HTTP permit and deadline. */
  readonly refresh?: (deadline: number) => Effect.Effect<void>;
  /**
   * Pure, synchronous resolution of one prediction fact's service day.
   * Implementations must fail closed: any missing, conflicting, ambiguous,
   * incomplete or expired proof resolves nothing. No clock, timestamp,
   * candidate-count or resource-ID heuristics.
   */
  readonly resolve: (prediction: Fact, request: Request) => Resolution;
}

export class Service extends Context.Service<Service, Interface>()("beacon/IdentityEvidence") {}

/**
 * Public V3 evidence gate: the pinned prediction transport supplies no
 * authoritative dated trip instance, so no prediction is ever resolved.
 * A unique timetable candidate alone is not proof of the prediction's day.
 */
export const v3Gate = Layer.succeed(Service, {
  resolve: () => ({ _tag: "Unresolved", reason: "missing" }) as Resolution,
});

/**
 * ENGINE-SCENARIO-ONLY provider for offline tests and clearly labeled fixtures.
 * The resolution function receives prediction facts whose service day the real
 * V3 adapter cannot establish; returning a day here is a synthetic proof input,
 * never a claim that live V3 payloads carry service-day evidence.
 */
export const synthetic = (
  resolve: (prediction: Fact, request: Request) => Resolution,
): Layer.Layer<Service> => Layer.succeed(Service, { resolve });

export * as IdentityEvidence from "./identity-evidence.ts";
