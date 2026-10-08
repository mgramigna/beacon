import { Layer } from "effect";
import { DeviceAuth } from "../../src/auth.ts";
import { DemoWeather } from "../../src/demo/weather.ts";
import { serve as serveNode } from "../../src/node.ts";
import { NormalizedOutcomes } from "../../src/normalized-outcomes.ts";
import { SnapshotApplication } from "../../src/snapshot.ts";
// Test hosting adapter owns the Web runtime, just like the production hosting root.
// oxlint-disable-next-line anti-slop-effect/no-service-constructor-imports
import { makeWebHandler as makeApplicationWebHandler } from "../../src/web.ts";
import { OfflineFixtures } from "./fixtures.ts";

/** Synthetic defaults are test conveniences, not application dependencies. */
export const snapshotLayer = SnapshotApplication.layer.pipe(Layer.provide(DemoWeather.available));

export const makeWebHandler = <E>(
  outcomes: Layer.Layer<NormalizedOutcomes.Service, E>,
  auth: typeof DeviceAuth.layer = DeviceAuth.layer,
) => makeApplicationWebHandler({ outcomes, auth, weather: DemoWeather.available });

export const serve = <E = never>(
  outcomes: Layer.Layer<NormalizedOutcomes.Service, E> = OfflineFixtures.layer,
) => serveNode({ outcomes, auth: DeviceAuth.layer, weather: DemoWeather.available });
