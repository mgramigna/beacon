import { Config, Layer } from "effect";
import { FetchHttpClient, HttpClient } from "effect/unstable/http";
import { IdentityEvidence } from "./identity-evidence.ts";
import { GtfsRtEvidence } from "./gtfs-rt-evidence.ts";
import { MbtaSource } from "./mbta-source.ts";
import { ScheduledOutcomes } from "./scheduled-outcomes.ts";
import { engineEvidence, FixtureTransport } from "./demo/mbta.ts";
import { DemoWeather } from "./demo/weather.ts";
import { Weather } from "./weather.ts";

/**
 * Complete application compositions for the three development modes. Every
 * mode assembles the same finished transit pipeline — validated source
 * generations, shared refresh coordination, request protection, authentication
 * and final policy — behind one v1 application boundary; only the source
 * transport and identity-evidence layers differ.
 *
 * - fixture (default): clock-relative synthetic MBTA transport, no MBTA key,
 *   no external network. Real pipeline, honest V3 identity limitation.
 * - engine: same fixture transport plus a clearly labeled synthetic
 *   dated-evidence provider, so prediction rules whose identity the current
 *   V3 facts cannot establish can still be demonstrated.
 * - live: Config-backed MBTA_API_KEY, the version-pinned V3 adapter and
 *   public GTFS-RT dated evidence (no credentials sent to the feed). Missing
 *   or invalid live configuration fails closed; a key alone never selects
 *   this mode, and failures never silently fall back to fixtures.
 */

/** Synthetic, non-secret adapter credential owned by the fixture transport.
 * It authenticates nothing upstream and is never treated as a secret. */
const fixtureApiKey = "fixture-synthetic-key";

export const fixtureOutcomes = (
  transport: Layer.Layer<HttpClient.HttpClient> = FixtureTransport.layer,
) =>
  ScheduledOutcomes.layer.pipe(
    Layer.provide(MbtaSource.layerWithKey(fixtureApiKey)),
    Layer.provide(transport),
    // Public V3 predictions carry no service-day proof; the gate stays closed.
    Layer.provide(IdentityEvidence.v3Gate),
  );

export const engineOutcomes = (
  transport: Layer.Layer<HttpClient.HttpClient> = FixtureTransport.layer,
) =>
  ScheduledOutcomes.layer.pipe(
    Layer.provide(MbtaSource.layerWithKey(fixtureApiKey)),
    Layer.provide(transport),
    Layer.provide(engineEvidence),
  );

export const liveOutcomes = (
  transport: Layer.Layer<HttpClient.HttpClient> = FetchHttpClient.layer,
) =>
  ScheduledOutcomes.layer.pipe(
    Layer.provide(MbtaSource.layer),
    Layer.provide(GtfsRtEvidence.layer),
    Layer.provide(transport),
  );

/** Explicit mode selection. Presence of an MBTA key alone must not switch
 * modes: the default stays fixture. */
export const modeConfig = Config.literals(["fixture", "engine", "live"], "BEACON_MODE").pipe(
  Config.withDefault("fixture"),
);

export const modeOutcomes = (mode: "fixture" | "engine" | "live") =>
  mode === "live" ? liveOutcomes() : mode === "engine" ? engineOutcomes() : fixtureOutcomes();

/** Fixture modes stay fully offline; explicit live mode acquires and retains NWS
 * forecasts for the configured representative point. */
export const modeWeather = (mode: "fixture" | "engine" | "live") =>
  mode === "live" ? Weather.live : mode === "engine" ? DemoWeather.partial : DemoWeather.available;

/** Human-readable composition description for entrypoint startup logs. */
export const modeDescription = (mode: "fixture" | "engine" | "live") =>
  mode === "live"
    ? "Live MBTA API (BEACON_MODE=live)"
    : mode === "engine"
      ? "Engine-scenario fixture API (synthetic dated evidence, not live V3)"
      : "Offline fixture API (real pipeline, no MBTA access)";

export * as Pipeline from "./pipeline.ts";
