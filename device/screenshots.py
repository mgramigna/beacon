#!/usr/bin/env python3
"""Render README screenshots of each Beacon screen as LED-panel-style PNGs.

The frames come from the real device renderer in ``beacon_app``, fed a
showcase snapshot built from the API weather fixture plus sample departures,
so the images match what the panel shows pixel for pixel. Standard library
only: PNGs are encoded with zlib.
"""

import json
import struct
import sys
import zlib
from pathlib import Path

DEVICE_DIR = Path(__file__).resolve().parent
REPO_ROOT = DEVICE_DIR.parent
sys.path.insert(0, str(DEVICE_DIR))

from beacon_app import Controller, HEIGHT, PALETTE, WIDTH  # noqa: E402

CELL = 12  # Output pixels per LED.
RADIUS = 0.42  # LED radius as a fraction of the cell.
SUBSAMPLES = 4  # Per-axis antialiasing samples.
OFF_LED = (14, 14, 14)
BACKGROUND = (0, 0, 0)

# (file name, screen start in the rotation, snapshot variant)
SHOTS = (
    ("screen-green-b.png", 2000, "clear"),
    ("screen-bus-65.png", 10000, "clear"),
    ("screen-home.png", 18000, "clear"),
    ("screen-home-rain.png", 18000, "rain"),
)

# Minutes from the reference time, and whether the departure is live.
DEPARTURES = {
    "green_b_inbound": ((4, "predicted"), (11, "predicted"), (23, "scheduled")),
    "green_b_outbound": ((6, "predicted"), (18, "scheduled")),
    "65_inbound": ((7, "predicted"), (19, "scheduled"), (34, "scheduled")),
}


def _snapshot(variant):
    fixture = REPO_ROOT / "packages" / "api" / "fixtures" / "snapshot-weather-available.json"
    snapshot = json.loads(fixture.read_text())
    reference = snapshot["clock"]["referenceAt"]
    for key, departures in DEPARTURES.items():
        snapshot["services"][key] = {
            "state": "available",
            "reasons": [],
            "departures": [
                {
                    "departureAt": reference + minutes * 60 + 30,
                    "source": source,
                    "validatedAt": reference - 30,
                    "validUntil": reference + 600,
                    "flags": [],
                }
                for minutes, source in departures
            ],
        }
    if variant == "rain":
        for index, period in enumerate(snapshot["weather"]["periods"]):
            period.pop("skyCover", None)
            period["symbol"] = "rain"
            period["temperature"] = 48 + index % 4
            period["feelsLike"] = period["temperature"] - 5
            period["precipitation"] = 70
    return snapshot


def _frame(snapshot, at_ms):
    body = json.dumps(snapshot).encode()
    controller = Controller()
    controller.step(0, {
        "status": 200,
        "headers": {"Content-Type": "application/json", "Content-Length": str(len(body))},
        "body": body,
    })
    if controller.accepted is not True:
        raise RuntimeError("showcase snapshot was rejected: %s" % controller.diagnostic_reason)
    frame, _ = controller.step(at_ms)
    return frame


def _lit(value):
    """Brighten the dim indoor palette so a photo-like image reads on screen."""
    red, green, blue = (value >> 16) & 0xFF, (value >> 8) & 0xFF, value & 0xFF
    return tuple(round(255 * (channel / 255) ** 0.45) for channel in (red, green, blue))


def _coverage():
    """Antialiased coverage of one LED disc inside a CELL x CELL tile."""
    center = CELL / 2
    radius = RADIUS * CELL
    tile = []
    for y in range(CELL):
        row = []
        for x in range(CELL):
            inside = 0
            for sy in range(SUBSAMPLES):
                for sx in range(SUBSAMPLES):
                    dx = x + (sx + 0.5) / SUBSAMPLES - center
                    dy = y + (sy + 0.5) / SUBSAMPLES - center
                    inside += dx * dx + dy * dy <= radius * radius
            row.append(inside / (SUBSAMPLES * SUBSAMPLES))
        tile.append(row)
    return tile


def _png(frame):
    tile = _coverage()
    colors = [_lit(value) for value in PALETTE]
    width, height = WIDTH * CELL, HEIGHT * CELL
    rows = bytearray()
    for y in range(height):
        rows.append(0)  # No PNG filter.
        led_y, tile_y = divmod(y, CELL)
        for x in range(width):
            led_x, tile_x = divmod(x, CELL)
            index = frame[led_y * WIDTH + led_x]
            led = colors[index] if index else OFF_LED
            alpha = tile[tile_y][tile_x]
            rows.extend(round(b + (c - b) * alpha) for c, b in zip(led, BACKGROUND))

    def chunk(kind, data):
        return (struct.pack(">I", len(data)) + kind + data
                + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF))

    return (b"\x89PNG\r\n\x1a\n"
            + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(bytes(rows), 9))
            + chunk(b"IEND", b""))


def main():
    destination = Path(sys.argv[1]) if len(sys.argv) > 1 else REPO_ROOT / "docs" / "images"
    destination.mkdir(parents=True, exist_ok=True)
    for name, at_ms, variant in SHOTS:
        path = destination / name
        path.write_bytes(_png(_frame(_snapshot(variant), at_ms)))
        print("WROTE", path)


if __name__ == "__main__":
    main()
