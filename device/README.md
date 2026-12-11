# Beacon device application

Production boot uses `code.py`, `beacon_app.py`, `beacon_network.py`, and `beacon_diagnostics.py`. It initializes the proven 64×32 two-bit framebuffer, displays `STARTING`, then makes an authenticated production snapshot request. The hardware-independent controller strictly validates the combined transit, clock, and weather contract before rotating Green-B inbound (8 s), route 65 inbound (8 s), and home (12 s) screens. Screens switch directly at the end of each interval, without animation. Green-B outbound is accepted but not displayed. Successful refreshes preserve the current rotation. Invalid settings and HTTP 401/403 responses show amber `CHECK SETTINGS` guidance and retry every ten minutes; corrected Wi-Fi or API credentials are read again and recover without a reboot. Other failed initial requests retain `STARTING` until recovery.

Accepted snapshots anchor time to `referenceAt + 3` seconds at validated receipt. Countdown and Service-cycle time then advance from CircuitPython's wrap-safe monotonic ticks without using the board RTC. Passed rows disappear at their departure instant, including after a blocking request returns. Exhausting an available Service leaves its header and blank rows and requests an immediate replacement when no failure wait is active; otherwise accepted state polls every 30 seconds. Regressing snapshot clocks and clocks more than 60 seconds ahead of the extrapolated anchor are rejected without replacing or re-anchoring the accepted display. When retained evidence expires before its Departure, that Service immediately replaces its bottom row with amber `OLD DATA`; rows continue to depart, and the Service becomes a red full-screen `OFFLINE` state after a two-minute grace period. Failed requests never refresh this retained evidence. A newly accepted snapshot resets aging independently for each Service.

Transient failures retry after 30, 60, 120, 240, then at most 300 seconds, with deterministic 0–3 second jitter below the ceiling. A valid response resets that sequence. HTTP 429 uses a valid decimal `Retry-After` as a minimum (even above five minutes), otherwise waits at least 60 seconds, and never shortens the current backoff. Redirects are never followed. No historical measurement probes run at boot.

Every screen shares one grid: a header with the screen identity at left and a dim Eastern wall clock (no `A`/`P`) at right, one 5×7 "hero" value, then two dim 3×5 rows. The clock colon blinks on anchored half-seconds so a hung board is visible. Transit headers are green `GREEN B` or yellow `BUS 65`; the hero is the next departure (`6 MIN`, or a blinking `NOW` under one minute) with its absolute time (`A`/`P`) right-aligned, followed by two later departures. Two-pixel left bars mark the source: blue means predicted or estimated; amber means Scheduled fallback, not guaranteed operation. The home header shows the local date (`SUN DEC 6`). Below it are three tiers: the current hour's Fahrenheit temperature as the hero; `HI`/`LO` for the next 24 hours, stacked at right and omitted unless every hour is present; plus a `39 FEEL` line under the hero when the current hour's NWS feels-like differs from the air temperature by at least 3°F, tinted cool (`COOL`) for wind chill or warm (`HOT`) for heat index and hidden when unknown or too wide to clear the `LO` column; and one bottom line. That line reads `PRECIP 6A` (or `PRECIP NOW`) with the peak chance of that stretch for the first hour within 18 hours whose precipitation chance is at least 30%, `NO PRECIP` only when all 18 hours are known and below 30%, and is blank when a missing hour or unknown chance comes first. `PRECIP` rather than `RAIN` because the contract carries probability, not type; for the same reason no sky-condition icon is drawn. A half-width or full-width amber top line distinguishes partial or stale data; red `NO WEATHER` (below the retained date and clock) and `-` represent unavailable and unknown data without inventing values. Secondary text uses `0x404040`; the `0x383838` and `0x1C1C1C` palette entries are left unused because two-bit depth likely truncates them to black. Eastern formatting uses modern US DST rules (2007 onward), evaluated separately for each displayed instant. `code.py` copies only changed pixels to the bitmap so small updates such as blinks stay cheap.

## Pinned platform

- Board: Adafruit MatrixPortal S3 (`adafruit_matrixportal_s3`)
- CircuitPython: 10.3.0, English (US), build date 2026-08-31
- UF2: [official board build](https://downloads.circuitpython.org/bin/adafruit_matrixportal_s3/en_US/adafruit-circuitpython-adafruit_matrixportal_s3-en_US-10.3.0.uf2), 3,755,520 bytes, SHA-256 `d39f70f7491d1437ce311e144215e0e09a30c5b49338eb1182028787d656807a`
- Adafruit bundle: 10.x release 20260910, pinned in `lib/BUNDLE.txt`
- Vendored subset: `adafruit_requests` 4.1.17, `adafruit_connection_manager` 3.1.8, and `adafruit_ticks` 1.1.7. File hashes are in `lib/BUNDLE.txt`.
- Display: 64×32 HUB75, `bit_depth=2`, using the MatrixPortal `MTX_*` pins listed in `code.py`
- Production CA: official GTS Roots R1 and R4 at `certs/gts-roots.pem`; provenance, fingerprint, validation, and renewal policy are in `certs/GTS_ROOT_R1.md`

Re-download the UF2 and bundle only from their recorded official sources and verify the SHA-256 hashes before use.

## Local settings

`settings.toml.example` is a value-free key list. Copy it to `device/settings.toml`, uncomment each key, and enter quoted values. The completed file is ignored by Git and is copied only when the board has no `settings.toml`; deployment never replaces existing device settings. Boot reads settings but never prints their values; checks do not read local settings. The device key must be 64 hexadecimal characters. `BEACON_PRODUCTION_URL` must be the full `https://` snapshot endpoint (for example `https://beacon-api.<account-subdomain>.workers.dev/v1/snapshot`). Wi-Fi must use the board-supported 2.4 GHz network.

## Check

Run the standalone gate from the repository root:

```sh
python3 device/check.py
```

It checks production, first-light, and probe-server Python syntax, statically resolves production and first-light CircuitPython imports, runs the complete-frame controller tests, verifies the checked-in weather preview is current, and rejects committed local settings or recognizable credential assignments. It does not import hardware modules on the host.

Generate or inspect the deterministic fixture-driven release preview without hardware:

```sh
python3 device/preview.py
open device/weather-preview.svg
```

To regenerate the README screenshots of every screen (Green Line B, Bus 65, home, and home with rain) as LED-panel-style PNGs in `docs/images/`, run `python3 device/screenshots.py`. They use the device renderer with the weather fixture plus sample departures.

The preview renders the home screen for each API weather fixture. Beside the current temperature, sky cover below 25% shows a sun or crescent, 25–74% adds a cloud, and 75% or above shows a cloud alone. The board switches day and night icons at the supplied sunrise and sunset. When the hourly forecast names rain, snow, or both, a rain cloud, snowflake, or mixed icon takes that spot. With neither a precipitation symbol nor sky cover, the space stays empty. All hour labels use Boston local time, evaluated per instant across DST. The precipitation chance shown is the highest hourly probability across the first likely stretch, not a combined probability. If the current hour is missing and nothing else can be claimed, the screen shows `NO WEATHER`. Up to 48 hourly periods are buffered; existing stale and expiry deadlines still apply.

**Feels-like rollout:** periods may now carry an optional `feelsLike`. Older firmware rejects that key and stops all refreshes, so deploy this firmware to the board before deploying the API that sends it.

**Rollout order (48-period horizon):** upgrade the board firmware first, verify it still accepts snapshots from the existing API, then deploy the expanded-horizon API. Older firmware rejects more than six periods or bodies above 4096 bytes, which also blocks transit/clock refreshes. For rollback, restore the six-period API first and verify its responses before restoring old firmware. The wire version remains 1; do not deploy this API to boards still on the old validator.

The preview uses the API-owned fresh, partial, stale, unavailable, extreme, and time-boundary fixtures. Regenerate it whenever framebuffer rendering changes. The controller regression gate additionally advances controlled monotonic time through exact screen/hour boundaries, forecast-window transitions and buffered tomorrow coverage, local midnight/year rollover, both DST transitions, tick wrap, blocked requests, independent transit/weather expiry, unsynchronized startup, and recovery. Tests observe only complete frames, accepted outcomes, and fetch scheduling through `Controller.step(...)`; transport tests use `beacon_network.fetch()`.

## Deploy over USB

1. Run `python3 device/check.py`.
2. Connect the board and confirm its `CIRCUITPY` volume is mounted. Keep the panel wired and powered according to `bring-up-log.md`; do not alter wiring while powered.
3. Run `device/deploy.sh`. Override the mount only when necessary: `CIRCUITPY_VOLUME=/path/to/CIRCUITPY device/deploy.sh`.
4. Wait for `DEPLOY COMPLETE`, allow the board to reload, and safely eject the volume before unplugging USB.

Deployment refuses an absent/non-CircuitPython/unwritable volume and insufficient capacity before mutation. It stages and backs up the fixed Beacon manifest, rolls back known files after a write failure, never touches unrelated files, and preserves device settings.

## Physical acceptance

Deployment now makes an authenticated production request; obtain owner authorization before deploying. Keep existing board settings in place (deployment preserves them). Deterministic acceptance does not replace the checks below: the API's complete weather acquisition path permits up to eight seconds. The device's eight-second socket timeout is not a whole-fetch deadline, so measure actual end-to-end snapshot latency on hardware and confirm display legibility before release.

1. Attach a serial monitor, deploy, and press Reset once. Expect `BEACON_STATE STARTING`, then recurring `BEACON_FETCH ACCEPTED state accepted elapsed_ms … next_ms 30000` and `BEACON_MEMORY free …` about every 30 seconds. Rejected requests safely report their state, fixed rejection reason, elapsed time, and next delay; `BEACON_HISTORY` adds allowlisted failure stages, reported Wi-Fi connectivity, uptime, snapshot age, heap, and retry diagnostics. `BEACON_DIAGNOSTICS version 1 storage ready` confirms the journal is usable. Diagnostics never include settings, authorization, exception text, or response bodies.
2. Verify `GREEN B` (8 s), `BUS 65` (8 s), and home (12 s) rotate with no animation. Every header should show a blinking-colon wall clock at right. Transit screens should show a large next-departure hero, two dim follow-up rows, right-aligned clock times, and blue/amber left bars. The home screen should show the date, the current temperature, `HI`/`LO`, and one precipitation line. Confirm countdowns and hour labels change smoothly across network polls and that no row remains after its displayed instant. Valid empty/unavailable outcomes must display honest transit or weather messages. If old-data fixtures are available, confirm amber `OLD DATA`/status-line indications are distinct from blue values and eventual red `OFFLINE`/`NO WEATHER` states; production may remain continuously fresh and never naturally show these states.
3. From approximately 5–15 feet and again in evening lighting, report text legibility, whether blue and amber bars are distinct, whether green and bus yellow are distinct, brightness comfort, cadence comfort, and any clipped/overlapping text. A photograph is useful; exclude credentials from the frame.
4. Observe for at least two minutes, then cold boot and confirm another accepted fetch. Report flicker, random pixels, resets, unusual noise, and heating. Disconnect panel AC immediately if any electrical or thermal concern appears.
5. Share only the fixed `BEACON_*` diagnostics above, never settings or credentials. Record results in `bring-up-log.md`.

## Ongoing diagnostics

- **Standalone failure history:** [diagnostics.md](diagnostics.md) explains deployment and later USB retrieval without leaving a computer attached. A bounded NVM journal preserves the latest sustained-failure incident separately from hourly checkpoints; an eight-observation RAM history exists only inside the running application VM and is lost when Ctrl-C ends `code.py`. Records contain only numeric fields and fixed codes. Flash writes are rate-limited, no CIRCUITPY filesystem writes or auto-reboots are added, and diagnostic failures do not intentionally change recovery behavior. Persistence is best-effort and still requires physical acceptance on the board.

- **Panel/wiring isolation:** retain `first-light.py` for provisioning and recovery. It uses built-ins only and needs neither Wi-Fi nor API credentials. With owner approval, stop the running application in the serial REPL, temporarily copy it to the board as `first-light.py`, and run `exec(open("first-light.py").read())`. This avoids replacing `code.py`. Follow the power/wiring precautions in `bring-up-log.md`; disconnect power before changing wiring. Ctrl-C stops the loop; reset restores production boot. Remove the temporary file afterward (deployment intentionally does not delete unrelated files).
- **Board-only production connectivity:** with the panel and barrel supply disconnected, use the serial REPL to stop boot with Ctrl-C. With explicit owner authorization for a production request and the deployed libraries, CA, and local settings present, run:

  ```python
  import beacon_network
  outcome = beacon_network.fetch()
  print("BEACON_DIAGNOSTIC", outcome.get("failure", "http"), outcome.get("status"))
  del outcome
  ```

  This uses the unchanged fixed-origin, verified production transport without initializing a framebuffer. It checks transport/framing, not full snapshot/controller acceptance. Do not print the outcome, headers, body, settings, or exception text. There is no separate authorization flag in production transport: obtain approval before the call. Reset resumes the normal application; do not reconnect panel wiring while powered.

- **Full on-panel acceptance:** use the production `BEACON_*` diagnostics and physical acceptance procedure above, not old measurement clients.
- **Controlled TLS / framing faults:** `probe/` remains available for board/runtime investigations and the outstanding direct-origin check; read [its safety and fixture limitations](probe/README.md) first. Host checks cannot establish board TLS behavior.

The completed issue #36 `network-probe.py` and `production-probe.py` experiments have been retired. Their findings, exact recovery commit, and retention decisions are recorded in [tool-history.md](tool-history.md). Production CA assets, deployment safeguards, preview/contract fixtures, and first-light remain active.

## Network boundary

Requests use the configured HTTPS snapshot URL from `settings.toml` (`BEACON_PRODUCTION_URL`), no redirects, identity encoding, connection close, and an eight-second per-operation socket timeout (not a whole-fetch deadline). TLS uses the default verified context plus the GTS R1/R4 trust bundle; trust-chain and hostname verification remain enabled. Each fetch constructs a fresh dedicated socket pool, including after a prior cleanup failure. Responses and socket cleanup are attempted on every path. A narrowly scoped compatibility adapter uses public socket cleanup, then unconditionally removes that pool's manager registry entry. This private-registry access is tied to pinned Connection Manager 3.1.8: its `release_references=True` path assumes a radio-helper registration that directly constructed pools lack, raising before removing the manager. Real-source host regression tests cover that boundary; library upgrades must recheck the adapter.

Subsequent fetches do not reuse the previous pool, manager, or available socket even when closing fails. Immediate native socket reclamation after failed cleanup is not guaranteed, nor do host tests establish that the physical multi-day allocation failure is resolved.

The shared validator requires status 200, JSON/optional UTF-8 charset, a positive decimal content length at most 8192, no encoding headers, and an exact delivered-body length. The Requests library frames reads by Content-Length and normalizes headers: surplus wire bytes and overwritten duplicate headers are not observable at this seam. Using a fresh dedicated pool for every fetch prevents reuse of surplus bytes from the previous connection. This preserves the previously accepted fixed-origin probe boundary rather than claiming a separate raw-wire HTTP parser.
