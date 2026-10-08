import { Config, Effect, Layer, Redacted, Schema } from "effect";
import { HttpEffect, HttpServerResponse } from "effect/unstable/http";
import { HttpApiMiddleware, HttpApiSecurity, OpenApi } from "effect/unstable/httpapi";

export class Unauthorized extends Schema.TaggedError<Unauthorized>()(
  "Unauthorized",
  {},
  {
    httpApiStatus: 401,
    identifier: "Unauthorized",
    description:
      "Missing, malformed or incorrect device key. Supply Authorization: Bearer <key>; no credential details are returned.",
  },
) {}

export class DeviceKeyConfigurationError extends Schema.TaggedError<DeviceKeyConfigurationError>()(
  "DeviceKeyConfigurationError",
  {},
) {}

export class Service extends HttpApiMiddleware.Service<Service>()("beacon/DeviceAuth", {
  error: Unauthorized,
  security: {
    bearer: HttpApiSecurity.bearer.pipe(
      HttpApiSecurity.annotateMerge(
        OpenApi.annotations({
          format: "64 hexadecimal characters",
          description:
            "Provisioned 256-bit device key, encoded as exactly 64 hexadecimal characters (case-insensitive), not a JWT. Send only in Authorization: Bearer <key>. In Swagger Authorize, enter the key without the Bearer prefix. Never embed a shared production key in publicly distributed frontend code; use trusted device provisioning. Use HTTPS outside trusted loopback development.",
        }),
      ),
    ),
  },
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
