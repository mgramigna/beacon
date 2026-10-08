import { Context, DateTime, Effect, Layer, Ref, Schema } from "effect";
import { HttpApiSchema } from "effect/unstable/httpapi";

/** Rejection of an authenticated request that exceeded the instance-local allowance.
 * The retry hint is the bounded, rounded wait until the next request is granted. */
export class TooManyRequests extends Schema.TaggedError<TooManyRequests>()(
  "TooManyRequests",
  {
    retryAfterSeconds: Schema.Int,
  },
  {
    description:
      "Authenticated polling allowance exhausted. Empty response body; wait at least Retry-After seconds before retrying.",
  },
) {}

/** Wire declaration: empty 429 body carrying the Retry-After header. */
export const response = TooManyRequests.pipe(
  HttpApiSchema.encodeToWithHeaders(
    {
      body: HttpApiSchema.Empty(429),
      headers: {
        "retry-after": Schema.String.annotate({
          description:
            "Integer wait in seconds, encoded as a decimal string, until the next request allowance. This is a delay, not an HTTP date.",
          examples: ["15"],
        }),
      },
    },
    {
      decode: ({ headers }) =>
        new TooManyRequests({ retryAfterSeconds: Number(headers["retry-after"]) }),
      encode: (error) => ({
        headers: { "retry-after": String(error.retryAfterSeconds) },
        body: undefined,
      }),
    },
  ),
);

interface Interface {
  /** Consumes one authenticated request from the instance-local allowance.
   * Fails with the wait until the next grant when the allowance is exhausted;
   * a rejected request never consumes a token. */
  readonly take: Effect.Effect<void, TooManyRequests>;
}

export class Allowance extends Context.Service<Allowance, Interface>()("beacon/RequestAllowance") {}

/** One application instance owns exactly one allowance; requests within the
 * instance share it and independent instances never do. Time comes from the
 * runtime clock, so tests stay deterministic. */
export const layerWith = (capacity: number, refillMs: number) =>
  Layer.effect(
    Allowance,
    Effect.gen(function* () {
      const bucket = yield* Ref.make<{ tokens: number; lastAt: number }>({
        tokens: capacity,
        lastAt: 0,
      });

      type Outcome =
        | { readonly _tag: "granted" }
        | { readonly _tag: "rejected"; readonly retryAfterSeconds: number };

      return Allowance.of({
        take: Effect.gen(function* () {
          const nowMs = DateTime.toEpochMillis(yield* DateTime.now);

          const result = yield* Ref.modify<{ tokens: number; lastAt: number }, Outcome>(
            bucket,
            (state): readonly [Outcome, { tokens: number; lastAt: number }] => {
              const elapsed = Math.max(0, nowMs - state.lastAt);
              const tokens = Math.min(capacity, state.tokens + elapsed / refillMs);

              if (tokens >= 1) {
                return [{ _tag: "granted" }, { tokens: tokens - 1, lastAt: nowMs }] as const;
              }

              return [
                {
                  _tag: "rejected",
                  retryAfterSeconds: Math.ceil(((1 - tokens) * refillMs) / 1000),
                },
                { tokens, lastAt: nowMs },
              ] as const;
            },
          );

          if (result._tag === "granted") return undefined;

          return yield* new TooManyRequests({ retryAfterSeconds: result.retryAfterSeconds });
        }).pipe(Effect.withSpan("RequestAllowance.take")),
      });
    }),
  );

/** Canonical device allowance: capacity four, refilled by one request every 15 seconds. */
export const layer = layerWith(4, 15_000);

export * as RequestAllowance from "./protection.ts";
