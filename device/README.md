# Beacon device shell

This directory contains the production CircuitPython application for the Adafruit MatrixPortal S3 and the historical bring-up probes. Production boot consists only of `code.py` and `beacon_app.py`; it initializes the proven 64×32, two-bit framebuffer and displays the deterministic `STARTING` frame. It performs no measurement probes or network requests yet.

## Pinned platform

- Board: Adafruit MatrixPortal S3 (`adafruit_matrixportal_s3`)
- CircuitPython: 10.3.0, English (US), build date 2026-08-31
- UF2: [official board build](https://downloads.circuitpython.org/bin/adafruit_matrixportal_s3/en_US/adafruit-circuitpython-adafruit_matrixportal_s3-en_US-10.3.0.uf2), 3,755,520 bytes, SHA-256 `d39f70f7491d1437ce311e144215e0e09a30c5b49338eb1182028787d656807a`
- Adafruit bundle: 10.x release 20260910, pinned in `lib/BUNDLE.txt`
- Vendored subset: `adafruit_requests` 4.1.17, `adafruit_connection_manager` 3.1.8, and `adafruit_ticks` 1.1.7. File hashes are in `lib/BUNDLE.txt`.
- Display: 64×32 HUB75, `bit_depth=2`, using the MatrixPortal `MTX_*` pins listed in `code.py`
- Production CA: official GTS Root R1 at `certs/gts-root-r1.pem`; provenance, fingerprint, validation, and renewal policy are in `certs/GTS_ROOT_R1.md`

Re-download the UF2 and bundle only from their recorded official sources and verify the SHA-256 hashes before use.

## Local settings

`settings.toml.example` is a value-free key list. Copy it to `device/settings.toml`, uncomment each key, and enter quoted values. The completed file is ignored by Git and is copied only when the board has no `settings.toml`; deployment never replaces existing device settings. Neither checks nor boot diagnostics read or print setting values.

## Check

Run the standalone gate from the repository root:

```sh
python3 device/check.py
```

It checks production Python syntax, statically resolves CircuitPython imports, runs the complete-frame controller tests, and rejects committed local settings or recognizable credential assignments. It does not import hardware modules on the host.

## Deploy over USB

1. Run `python3 device/check.py`.
2. Connect the board and confirm its `CIRCUITPY` volume is mounted. Keep the panel wired and powered according to `bring-up-log.md`; do not alter wiring while powered.
3. Run `device/deploy.sh`. Override the mount only when necessary: `CIRCUITPY_VOLUME=/path/to/CIRCUITPY device/deploy.sh`.
4. Wait for `DEPLOY COMPLETE`, allow the board to reload, and safely eject the volume before unplugging USB.

Deployment refuses an absent/non-CircuitPython/unwritable volume and insufficient capacity before mutation. It stages and backs up the fixed Beacon manifest, rolls back known files after a write failure, never touches unrelated files, and preserves device settings.

## Physical acceptance

After deployment, press Reset once and then perform one cold boot. Confirm both runs settle on a steady dim-red `STARTING` screen. Observe for at least two minutes and report: text appearance, flicker or random pixels, resets, smell, sparking, unusual noise, and heating. Disconnect panel AC immediately if any electrical or thermal concern appears; do not share `settings.toml` or credential values in diagnostics.
