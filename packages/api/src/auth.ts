import { Config, Effect, Layer, Redacted, Schema } from "effect";
import { HttpEffect, HttpServerResponse } from "effect/unstable/http";
import { HttpApiMiddleware, HttpApiSecurity } from "effect/unstable/httpapi";

export class Unauthorized extends Schema.TaggedError<Unauthorized>()(
  "Unauthorized",
  {},
  { httpApiStatus: 401 },
) {}
export class DeviceKeyConfigurationError extends Schema.TaggedError<DeviceKeyConfigurationError>()(
  "DeviceKeyConfigurationError",
  {},
) {}

export class Service extends HttpApiMiddleware.Service<Service>()("beacon/DeviceAuth", {
  error: Unauthorized,
  security: { bearer: HttpApiSecurity.bearer },
}) {}

const isDeviceKey = (value: string) => value.length === 64 && /^[0-9a-fA-F]+$/.test(value);
const bytes = (hex: string) =>
  Uint8Array.from(hex.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));
const challenge = new TextEncoder().encode("beacon/device-auth/v1");

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const secret = yield* Config.redacted("DEVICE_KEY").pipe(
      Effect.mapError(() => new DeviceKeyConfigurationError()),
    );
    if (!isDeviceKey(Redacted.value(secret))) return yield* new DeviceKeyConfigurationError();
    const key = yield* Effect.tryPromise({
      try: () =>
        globalThis.crypto.subtle.importKey(
          "raw",
          bytes(Redacted.value(secret)),
          { name: "HMAC", hash: "SHA-256" },
          false,
          ["sign", "verify"],
        ),
      catch: () => new DeviceKeyConfigurationError(),
    });
    const signature = yield* Effect.tryPromise({
      try: () => globalThis.crypto.subtle.sign("HMAC", key, challenge),
      catch: () => new DeviceKeyConfigurationError(),
    });
    return Service.of({
      bearer: Effect.fn("DeviceAuth.verify")(function* (effect, { credential }) {
        yield* HttpEffect.appendPreResponseHandler((_request, response) =>
          Effect.succeed(HttpServerResponse.setHeader(response, "cache-control", "no-store")),
        );
        const value = Redacted.value(credential);
        if (!isDeviceKey(value)) return yield* new Unauthorized();
        // Delegate the fixed-size MAC comparison to WebCrypto, never JavaScript string equality.
        const valid = yield* Effect.tryPromise({
          try: async () => {
            const candidate = await globalThis.crypto.subtle.importKey(
              "raw",
              bytes(value),
              { name: "HMAC", hash: "SHA-256" },
              false,
              ["verify"],
            );
            return globalThis.crypto.subtle.verify("HMAC", candidate, signature, challenge);
          },
          catch: () => new Unauthorized(),
        });
        if (!valid) return yield* new Unauthorized();
        return yield* effect;
      }),
    });
  }),
);

export * as DeviceAuth from "./auth.ts";
