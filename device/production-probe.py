"""One-shot authorized production probe for issue #36; not product firmware."""

import gc
import json
import os
import sys
import time

import adafruit_requests
import board
import displayio
import framebufferio
import rgbmatrix
import socketpool
import ssl
import wifi

URL = "https://beacon-api-psi.vercel.app/v1/snapshot"
MAX_BODY_BYTES = 4096
SERVICES = ("green_b_inbound", "green_b_outbound", "65_inbound")


def memory(label, collect=False):
    if collect:
        gc.collect()
    print("PRODUCTION_MEMORY", label, "free", gc.mem_free(), "allocated", gc.mem_alloc())


def make_display():
    displayio.release_displays()
    matrix = rgbmatrix.RGBMatrix(
        width=64,
        height=32,
        bit_depth=2,
        rgb_pins=[
            board.MTX_R1,
            board.MTX_G1,
            board.MTX_B1,
            board.MTX_R2,
            board.MTX_G2,
            board.MTX_B2,
        ],
        addr_pins=[board.MTX_ADDRA, board.MTX_ADDRB, board.MTX_ADDRC, board.MTX_ADDRD],
        clock_pin=board.MTX_CLK,
        latch_pin=board.MTX_LAT,
        output_enable_pin=board.MTX_OE,
    )
    display = framebufferio.FramebufferDisplay(matrix, auto_refresh=True)
    bitmap = displayio.Bitmap(64, 32, 2)
    palette = displayio.Palette(2)
    palette[0] = 0x000000
    palette[1] = 0x004000
    group = displayio.Group()
    group.append(displayio.TileGrid(bitmap, pixel_shader=palette))
    display.root_group = group
    return display, bitmap


def validate(value):
    if not isinstance(value, dict) or set(value) != {"version", "clock", "services"}:
        raise ValueError("snapshot keys")
    if value["version"] != 1:
        raise ValueError("snapshot version")
    if set(value["services"]) != set(SERVICES):
        raise ValueError("service keys")
    count = 0
    for service in SERVICES:
        outcome = value["services"][service]
        departures = outcome["departures"]
        if len(departures) > 3:
            raise ValueError("departure count")
        count += len(departures)
    return count


def fetch(session, key):
    response = None
    body = bytearray()
    try:
        response = session.get(
            URL,
            timeout=5,
            allow_redirects=False,
            headers={
                "Authorization": "Bearer " + key,
                "Accept": "application/json",
                "Accept-Encoding": "identity",
                "Connection": "close",
            },
        )
        if response.status_code != 200:
            raise ValueError("status %d" % response.status_code)
        headers = response.headers
        if headers.get("transfer-encoding") is not None:
            raise ValueError("transfer encoding")
        if headers.get("content-encoding") is not None:
            raise ValueError("content encoding")
        if not headers.get("content-type", "").lower().startswith("application/json"):
            raise ValueError("content type")
        length_text = headers.get("content-length")
        if length_text is None:
            raise ValueError("missing content length")
        length = int(length_text)
        if length > MAX_BODY_BYTES:
            raise ValueError("body too large")
        for chunk in response.iter_content(chunk_size=128):
            body.extend(chunk)
            if len(body) > MAX_BODY_BYTES:
                raise ValueError("body too large while reading")
        if len(body) != length:
            raise ValueError("truncated body")
        value = json.loads(bytes(body).decode("utf-8"))
        return value, len(body), validate(value)
    finally:
        if response is not None:
            response.close()


def main():
    print("PRODUCTION_PIN", sys.implementation)
    display, bitmap = make_display()
    memory("display_ready", True)
    if not wifi.radio.connected:
        wifi.radio.connect(
            os.getenv("CIRCUITPY_WIFI_SSID"),
            os.getenv("CIRCUITPY_WIFI_PASSWORD"),
        )
    pool = socketpool.SocketPool(wifi.radio)
    with open("/certs/gts-root-r1.pem", "r") as root_file:
        context = ssl.create_default_context()
        context.load_verify_locations(cadata=root_file.read())

    unrelated = adafruit_requests.Session(pool, context)
    response = None
    try:
        response = unrelated.get(
            "https://self-signed.badssl.com/",
            timeout=5,
            allow_redirects=False,
            stream=True,
        )
        print("PRODUCTION_TLS unrelated_ca FAIL unexpected_success")
    except Exception as error:
        print("PRODUCTION_TLS unrelated_ca PASS", repr(error))
    finally:
        if response is not None:
            response.close()

    if os.getenv("BEACON_PRODUCTION_AUTHORIZED") != "1":
        raise RuntimeError("production probe not authorized")
    key = os.getenv("BEACON_PRODUCTION_DEVICE_KEY")
    if not key or len(key) != 64:
        raise RuntimeError("production key missing or malformed")

    memory("before_fetch", True)
    session = adafruit_requests.Session(pool, context)
    start = time.monotonic_ns()
    value, size, count = fetch(session, key)
    elapsed = (time.monotonic_ns() - start) // 1000000
    memory("after_parse", False)

    for index, service in enumerate(SERVICES):
        departures = len(value["services"][service]["departures"])
        for x in range(2, 2 + departures * 8):
            for y in range(3 + index * 10, 8 + index * 10):
                bitmap[x, y] = 1
    print(
        "PRODUCTION_RESULT PASS",
        "bytes=%d departures=%d elapsed_ms=%d" % (size, count, elapsed),
    )
    value = None
    memory("after_release", True)
    print("PRODUCTION_PROBE COMPLETE")


try:
    main()
except Exception as error:
    print("PRODUCTION_RESULT FAIL", repr(error))
    raise
