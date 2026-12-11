# Beacon

Beacon is a personal LED-matrix departure and weather display built for an Adafruit MatrixPortal S3 and a 64×32 RGB LED panel, backed by an Effect v4 snapshot API running on Cloudflare Workers.

> **Scope:** Beacon is a personal project shared as a reference and starting point, not a turnkey multi-city product. Its transit pipeline and display screens are hardcoded to specific Boston MBTA stops (Green Line B and Bus 65) and NWS hourly forecasts for a configured coordinate.

## What it looks like

The board rotates through Green Line B departures (8 s), Bus 65 departures (8 s), and a home screen with the date, temperature, feels-like, and precipitation outlook (12 s).

| Green Line B                                                      | Bus 65                                                                     |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------- |
| ![Green Line B departures](docs/images/screen-green-b.png)        | ![Bus 65 departures](docs/images/screen-bus-65.png)                        |
| **Home**                                                          | **Home, rain**                                                             |
| ![Home screen with date and weather](docs/images/screen-home.png) | ![Home screen with rain in the forecast](docs/images/screen-home-rain.png) |

A blue bar marks a live prediction and an amber bar a scheduled departure. These images come from the device's own renderer with sample data, not a camera; regenerate them with `python3 device/screenshots.py`.

## How it works

Beacon splits work cleanly between a small server API and a constrained CircuitPython client:

1. **Snapshot API (`packages/api/`, `infra/worker.ts`, `alchemy.run.ts`)** — An Effect v4 `GET /v1/snapshot` endpoint deployed to Cloudflare Workers with [Alchemy](https://alchemy.run). It queries MBTA V3 timetables and predictions (joined with GTFS-RT TripUpdates service-day evidence) alongside NWS hourly weather and apparent temperature, normalizes and caches them per isolate, and serves a strict, size-bounded JSON contract authenticated by a 256-bit bearer key.
2. **Device firmware (`device/`)** — A CircuitPython 10.3.0 application for the MatrixPortal S3 driving a 64×32 2-bit HUB75 matrix. It validates every snapshot fail-closed over verified TLS, rotates between transit departure screens and a home date/temperature/feels-like/precipitation screen using wrap-safe monotonic countdowns, shows explicit stale and offline states instead of inventing data, and keeps bounded failure diagnostics in NVM.

## Hardware

- **Board:** Adafruit MatrixPortal S3 (`adafruit_matrixportal_s3`) running CircuitPython 10.3.0
- **Display:** 64×32 HUB75 RGB LED matrix (e.g. Adafruit 2277)
- **Power:** 5 V DC / 4 A supply for the panel (separate from USB during development; see [device/bring-up-log.md](device/bring-up-log.md) for wiring and safety notes)

## Quick start

### Prerequisites

- [Bun](https://bun.sh) `1.4.2` (Node `>=24`)
- Python 3 (for device host checks, controller tests, and SVG previews)

### 1. Run the API locally

Install dependencies:

```sh
bun install
```

Create `packages/api/.env` (ignored by Git) with a 64-character hex device key (for example `openssl rand -hex 32`):

```dotenv
DEVICE_KEY=<64-hex-char-nonproduction-key>
```

Start the local Worker:

```sh
bun run dev
```

By default `bun run dev` runs in **fixture mode** against deterministic clock-relative MBTA and weather data—no external API keys or network calls required. Set `BEACON_MODE=live` with `MBTA_API_KEY`, `WEATHER_LATITUDE`, `WEATHER_LONGITUDE`, and `NWS_USER_AGENT` to hit live MBTA and NWS endpoints. See [packages/api/README.md](packages/api/README.md) for full configuration, OpenAPI docs (`/docs`, `/openapi.json`), and Cloudflare Workers deployment via `bun run deploy`.

### 2. Verify and deploy the device firmware

Run the host-side device checks (syntax, CircuitPython imports, MicroPython compatibility, controller/transport tests, preview freshness, and secret checks):

```sh
python3 device/check.py
```

Preview the rendered home-screen weather fixtures without hardware:

```sh
python3 device/preview.py
```

(Outputs [device/weather-preview.svg](device/weather-preview.svg).)

To deploy over USB to a mounted `CIRCUITPY` volume:

1. Copy [device/settings.toml.example](device/settings.toml.example) to `device/settings.toml` (ignored by Git) and fill in your 2.4 GHz Wi-Fi credentials, `BEACON_PRODUCTION_DEVICE_KEY`, and `BEACON_PRODUCTION_URL`.
2. Run `device/deploy.sh` (set `CIRCUITPY_VOLUME=/path/to/CIRCUITPY` if your mount path differs from `/Volumes/CIRCUITPY`).

See [device/README.md](device/README.md) for pinned CircuitPython/library hashes, TLS trust anchors, physical acceptance steps, and diagnostics.

## Verification

Run the full repository verification suite from the root:

```sh
bun run fmt:check
bun run lint
bun run typecheck
bun run test
python3 device/check.py
```

## Repository layout

- [`packages/api/`](packages/api/) — Effect v4 snapshot API, MBTA/NWS adapters, contract fixtures, and Vitest suite ([API README](packages/api/README.md))
- [`infra/worker.ts`](infra/worker.ts) & [`alchemy.run.ts`](alchemy.run.ts) — Cloudflare Worker entrypoint and Alchemy stack
- [`device/`](device/) — CircuitPython firmware, vendored libraries, CA bundle, USB deployer, SVG preview, and host tests ([Device README](device/README.md))
- [`CONTEXT.md`](CONTEXT.md) — Domain glossary for Beacon's transit semantics
- [`docs/research/`](docs/research/) — Background notes on MBTA departure semantics, hosting tradeoffs, and display design
- [`THIRD-PARTY-LICENSES.md`](THIRD-PARTY-LICENSES.md) — License notices for vendored third-party libraries, lint plugins, and agent skills

## License

MIT — see [LICENSE](LICENSE). Vendored third-party components retain their original MIT licenses; see [THIRD-PARTY-LICENSES.md](THIRD-PARTY-LICENSES.md).
