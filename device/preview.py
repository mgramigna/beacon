#!/usr/bin/env python3
"""Generate a deterministic SVG review sheet from API-owned weather fixtures."""

import json
import sys
from pathlib import Path

DEVICE_DIR = Path(__file__).resolve().parent
REPO_ROOT = DEVICE_DIR.parent
sys.path.insert(0, str(DEVICE_DIR))

from beacon_app import Controller, HEIGHT, PALETTE, WIDTH  # noqa: E402

FIXTURES = (
    "snapshot-weather-available.json",
    "snapshot-weather-partial.json",
    "snapshot-weather-stale.json",
    "snapshot-weather-unavailable.json",
    "snapshot-weather-extreme.json",
    "snapshot-weather-time-boundary.json",
)
SCALE = 6
GAP = 28


def _response(value):
    body = json.dumps(value).encode()
    return {
        "status": 200,
        "headers": {"Content-Type": "application/json", "Content-Length": str(len(body))},
        "body": body,
    }


def render():
    fixture_dir = REPO_ROOT / "packages" / "api" / "fixtures"
    panel_width = WIDTH * SCALE
    panel_height = HEIGHT * SCALE
    height = len(FIXTURES) * (panel_height + GAP) + GAP
    lines = [
        '<svg xmlns="http://www.w3.org/2000/svg" width="%d" height="%d" viewBox="0 0 %d %d">'
        % (panel_width + 2 * GAP, height, panel_width + 2 * GAP, height),
        '<rect width="100%" height="100%" fill="#181818"/>',
    ]
    for index, name in enumerate(FIXTURES):
        value = json.loads((fixture_dir / name).read_text())
        controller = Controller()
        controller.step(0, _response(value))
        frame, _ = controller.step(16000)
        top = GAP + index * (panel_height + GAP)
        lines.append('<text x="%d" y="%d" fill="#ddd" font-family="monospace" font-size="12">%s</text>'
                     % (GAP, top - 8, name))
        lines.append('<rect x="%d" y="%d" width="%d" height="%d" fill="#000"/>'
                     % (GAP, top, panel_width, panel_height))
        for offset, color_index in enumerate(frame):
            if color_index:
                x = GAP + (offset % WIDTH) * SCALE
                y = top + (offset // WIDTH) * SCALE
                lines.append('<rect x="%d" y="%d" width="%d" height="%d" fill="#%06x"/>'
                             % (x, y, SCALE, SCALE, PALETTE[color_index]))
    lines.append("</svg>")
    return "\n".join(lines) + "\n"


def main():
    destination = Path(sys.argv[1]) if len(sys.argv) > 1 else DEVICE_DIR / "weather-preview.svg"
    destination.write_text(render())
    print("WROTE", destination)


if __name__ == "__main__":
    main()
