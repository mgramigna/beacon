# MatrixPortal S3 bring-up log

This log preserves milestone observations, not a current tool runbook. See [ongoing diagnostics](README.md#ongoing-diagnostics) and [tool lifecycle/recovery commit](tool-history.md) for active tools and the retired issue #36 clients. The controlled TLS/framing server remains available for the open direct-origin gate below.

## Issue #41 — advancing countdowns and polling

Status: owner-authorized deployment and physical acceptance passed on 2026-09-13.

- USB deployment completed and preserved existing device settings.
- The production controller continuously advanced countdowns from the accepted snapshot anchor, removed passed rows, and continued the eight-second Green-B/route 65 cycle around network polls.
- Accepted state polled at the configured 30-second cadence; the owner reported that the complete display behavior looked great and worked as expected.
- The owner reported no stale row, visible disruption, flicker, reset, random pixel, unusual noise, or heating during verification.
- Host verification: 31 device tests plus standalone syntax/import/secret checks passed; root formatting, lint, typecheck, and 301 tests passed before deployment.

## Issue #40 — two-Service cycling display

Status: owner-authorized deployment and physical acceptance passed on 2026-09-13.

- USB deployment completed and preserved existing device settings.
- Green-B inbound and route 65 inbound both rendered from the production snapshot and alternated automatically.
- The owner reviewed both screens from approximately 5–15 feet in evening lighting and reported that text was legible, the green and bus-yellow headers were distinct, blue and amber source bars were distinguishable, and brightness was comfortable.
- The initial eight-second cadence was comfortable and remains unchanged (`CYCLE_MS = 8000`).
- The fixed two-bit palette remains black `0x000000`, status red `0x400000`, Green-B green `0x004000`, white `0x808080`, prediction blue `0x000040`, Scheduled amber `0x804000`, bus yellow `0x404000`, and dim text `0x404040`.
- The owner reported no clipping, flicker, resets, unusual noise, or heating during the review.
- A soft reboot produced `BEACON_STATE STARTING`, `BEACON_FETCH ACCEPTED elapsed_ms 1293`, and `BEACON_MEMORY free 2025216`.
- Host verification: 26 device tests plus standalone syntax/import/secret checks passed; root formatting, lint, typecheck, and 301 tests passed before deployment.

## Issue #39 — first production Green-B screen

Status: owner-authorized board fetch, visual check, and cold boot passed. Serial heap/timing capture was not obtained for this run.

- USB deployment completed and preserved existing device settings.
- Owner observed Green-B Departures: one blue source bar with `0 MIN`, then two yellow/amber Scheduled fallback bars with `10` and `21` minutes.
- Owner reported the panel looks good with no flicker or other observed problems.
- Owner performed a cold boot and confirmed the display returned successfully.
- Static countdowns are intentional for this one-shot milestone; continuous clock/polling behavior is not yet implemented.
- Initial serial capture missed boot output, so no current-run heap or latency measurement is claimed.
- Host verification: 23 device tests plus standalone syntax/import/secret checks passed; root formatting, lint, typecheck, and tests passed before deployment.

Tracking: GitHub #36; staging and safety decisions: #33; architecture gates: #35.

## S1 — board-only bring-up

Status: passed. Owner performed on-device steps via USB from the Mac; panel and barrel supply were instructed to remain disconnected.

- Board: Adafruit MatrixPortal S3 with ESP32S3, board ID `adafruit_matrixportal_s3`.
- Firmware: Adafruit CircuitPython 10.3.0, build date 2026-08-31, confirmed from `boot_out.txt` and owner-pasted REPL banner.
- UF2: `adafruit-circuitpython-adafruit_matrixportal_s3-en_US-10.3.0.uf2`, downloaded from the official CircuitPython board download.
- USB: board detected after cable change; `MATRXS3BOOT` mounted after Reset double-press; `CIRCUITPY` mounted after owner installed UF2.
- Serial REPL: owner ran `print("Hello from Beacon")` and observed `Hello from Beacon`.
- Wi-Fi: owner observed their SSID in a scan and connected interactively; `wifi.radio.connected` returned `True`.
- Credentials were entered by the owner, not recorded here. Persistent Wi-Fi configuration has not been established.
- Library bundle / Requests versions: not installed or pinned yet.
- Available heap: not measured yet.

## S2 — panel first-light

Status: passed under supervised bench-test conditions.

- Panel: Adafruit 64×32 RGB LED matrix, product 2277.
- Power supply: model `J302-0504000D`, rated 5 V DC / 4 A, center-positive.
- Separate-power topology verified: Mac USB powered the MatrixPortal; the 5 V supply powered the panel through a female 2.1 mm barrel adapter and the supplied panel power cable. The MatrixPortal's `5V`/`GND` posts remained unused.
- Panel power polarity was visually verified before power-up: both red conductors to panel `VCC`, both black conductors to panel `GND`; adapter red to `+`, black to `-`.
- HUB75 signal used the supplied keyed IDC ribbon cable and the panel input connector.
- First-light program: `device/first-light.py`, using only built-in CircuitPython modules at 64×32 and two-bit color depth.
- Observed result: sparse red `BEACON` text remained steady with no reported missing/random pixels, flicker, resets, smell, sparking, noise, or obvious heating.
- Initial attempts remained black. During diagnosis, the panel-side HUB75 connection was changed and loose connections were tightened before the successful attempt, so the original cause was not isolated.
- The barrel adapter's fork terminals remained exposed for this short, attended test on a nonconductive surface. They must be insulated before permanent or unattended use.

## S3 — initial dim palette

Status: passed for the first-light red under the observed room conditions.

- Matrix color depth: two bits.
- Selected first-light red: `0x400000`.
- Sparse `BEACON` text was visible and judged comfortable by the owner.
- Re-check the palette at the intended mounting distance and in evening light when placement is known.

## S4 — insulated post-first-light check

Status: passed.

- The owner reported that UL-listed vinyl electrical tape securely covers the barrel-adapter terminal end and that the terminal is properly insulated.
- The owner reported a successful post-insulation first-light check.

## S5 — issue #36 network/payload probe

Status: passed after explicitly configuring the production trust anchor.

Pinned test configuration:

- CircuitPython: 10.3.0, build 2026-08-31, MatrixPortal S3 build/board ID `adafruit_matrixportal_s3`.
- Adafruit CircuitPython Bundle: 10.x dated 20260910; archive SHA-256 `300c0839ccac2073d28da87a26804c2342de13185c5a7f40d3e8865f276abd9a`.
- `adafruit_requests`: 4.1.17; `adafruit_connection_manager`: 3.1.8.
- Matrix: 64×32, two-bit color depth, active during the final measurements.

Observed results:

- Persistent Wi-Fi setup passed after selecting the 2.4 GHz SSID and preserving its curly apostrophe in TOML as `\u2019`. The board received `192.168.1.123` during this session. Credentials were entered locally and are not recorded here.
- Default `ssl.create_default_context()` rejected the deployed Vercel endpoint's current `*.vercel.app` Google Trust Services chain with `MBEDTLS_ERR_X509_FATAL_ERROR`. The production path therefore explicitly loads the official GTS Root R1 CA trust anchor (SHA-256 fingerprint `D9:47:43:2A:BD:E7:B7:FA:90:FC:2E:6B:59:10:1B:12:80:E0:E1:C7:E4:E4:0F:A3:C6:88:7F:FF:57:A7:F4:CF`, valid through 2036-06-22); provenance and maintenance policy are in `device/certs/GTS_ROOT_R1.md`. This context rejected an unrelated self-signed CA before the production retry.
- A freshly owner-authorized request to the exact production origin then passed with redirects disabled: the 1379-byte snapshot contained nine departures, fetched and parsed in 1745 ms. Free Python GC heap was 2,039,712 bytes before fetch, 1,992,528 bytes after parse, and 2,001,472 bytes after releasing the parsed value and collecting. The owner observed the temporary green service bars and the restored red `BEACON` display. The authorization flag was removed immediately after the one-shot request; the credential was not printed or recorded.
- Controlled private-CA tests over a temporary raw-TCP Funnel passed: the default context rejected the unknown CA; the explicitly trusted valid leaf succeeded; and a trusted wrong-host leaf failed specifically for hostname mismatch. Trusted expired and not-yet-valid leaves both succeeded, empirically confirming that this build does not enforce certificate dates while trust-chain and hostname checks remain active.
- A controlled 4090-byte valid snapshot containing nine departures fetched, parsed, and rendered with the panel active in 2417 ms.
- With the panel active, free Python GC heap was 2,036,592 bytes after display initialization, 2,019,408 bytes at the sampled pre-render low point, and 2,030,272 bytes after release/collection.
- Twenty fetch/parse/render cycles passed. Collected free heap remained stable at 1,993,440 bytes except cycles 5 and 20 at 1,988,544 bytes; sampled minimum was 1,988,544 bytes.
- Oversized, unknown-length/chunked, truncated, malformed JSON, gzip, HTML, and wrong-version responses were rejected. The public tunnel converted some origin framing, so direct truncated/unknown-length framing remains desirable if a direct controlled TLS route is established.
- A two-second request timeout, including Requests retry behavior, produced a 4073 ms worst application-blocking stall, under the approximately five-second threshold.
- A hard-reset run started at `ticks_ms=536821614`, crossed the intentionally early wrap, and ended at `25743`; wrap-safe elapsed time was 75041 ms.
- The owner observed the rendered numbers as stable with no flicker, resets, smell, noise, or heating, then disconnected panel AC before further work.

## S6 — production display shell

Status: passed on 2026-09-13 for issue #38.

- The owner ran the manifest-scoped USB deployment; it preserved the existing device `settings.toml` and reported that all writes completed.
- The production `code.py` booted automatically and rendered the complete dim-red `STARTING` frame on the 64×32 panel.
- A Reset and a full cold boot both returned to the `STARTING` frame without manual intervention.
- During the two-minute observation, the owner judged the text stable and comfortable and reported no flicker, random pixels, unexpected resets, smell, sparking, unusual noise, or noticeable heating.

## Remaining gates

- Re-check dimming at final placement and in evening light.
- Direct origin framing checks remain desirable because the public HTTP tunnel converted some controlled origin responses; all required fault endpoints nevertheless produced fail-closed rejection on the board.
