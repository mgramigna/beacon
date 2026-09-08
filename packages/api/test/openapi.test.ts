import { expect, it } from "@effect/vitest";
import { ConfigProvider, Effect, Layer } from "effect";
import { OpenApi } from "effect/unstable/httpapi";
import { DeviceAuth } from "../src/auth.ts";
import { SnapshotApi } from "../src/http.ts";
import { NormalizedOutcomes } from "../src/normalized-outcomes.ts";
import { makeWebHandler } from "../src/web.ts";

it("serves public API documentation while keeping snapshots authenticated", async () => {
  let preparations = 0;
  const outcomes = Layer.succeed(NormalizedOutcomes.Service, {
    prepare: () => {
      preparations++;
      return Effect.die("Documentation requests must not prepare snapshots");
    },
  });
  const auth = DeviceAuth.layer.pipe(
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({ DEVICE_KEY: "0123456789abcdef".repeat(4) }),
      ),
    ),
  );
  const web = makeWebHandler(outcomes, auth);
  try {
    const response = await web.handler(new Request("http://localhost/openapi.json"));
    const spec = await response.json();
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(spec).toEqual(OpenApi.fromApi(SnapshotApi));
    expect(spec).toMatchObject({
      openapi: "3.1.0",
      paths: {
        "/v1/snapshot": {
          get: {
            responses: { "200": {}, "401": {}, "429": {}, "500": {} },
            security: [{ bearer: [] }],
          },
        },
      },
    });

    const docs = await web.handler(new Request("http://localhost/docs"));
    const html = await docs.text();
    expect(docs.status).toBe(200);
    expect(docs.headers.get("content-type")).toContain("text/html");
    expect(html).toContain("SwaggerUIBundle");
    expect(html).toContain("/v1/snapshot");

    const snapshot = await web.handler(new Request("http://localhost/v1/snapshot"));
    await snapshot.text();
    expect(snapshot.status).toBe(401);
    expect(preparations).toBe(0);
  } finally {
    await web.dispose();
  }
});
