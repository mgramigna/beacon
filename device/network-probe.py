"""Issue #36 measurement probe. This is test scaffolding, not product firmware."""

import gc
import json
import os
import sys
import time

import adafruit_connection_manager
import adafruit_requests
import board
import displayio
import framebufferio
import rgbmatrix
import socketpool
import ssl
import supervisor
import wifi
from adafruit_ticks import ticks_add, ticks_diff

WIDTH = 64
HEIGHT = 32
BIT_DEPTH = 2
MAX_BODY_BYTES = 8192
SYNTHETIC_KEY = "0" * 64
PRODUCTION_URL = "https://beacon-api-psi.vercel.app/v1/snapshot"
SERVICE_NAMES = ("green_b_inbound", "green_b_outbound", "65_inbound")
DIGITS = {
    "0": (0b111, 0b101, 0b101, 0b101, 0b111),
    "1": (0b010, 0b110, 0b010, 0b010, 0b111),
    "2": (0b111, 0b001, 0b111, 0b100, 0b111),
    "3": (0b111, 0b001, 0b111, 0b001, 0b111),
    "4": (0b101, 0b101, 0b111, 0b001, 0b001),
    "5": (0b111, 0b100, 0b111, 0b001, 0b111),
    "6": (0b111, 0b100, 0b111, 0b101, 0b111),
    "7": (0b111, 0b001, 0b010, 0b010, 0b010),
    "8": (0b111, 0b101, 0b111, 0b101, 0b111),
    "9": (0b111, 0b101, 0b111, 0b001, 0b111),
}


def report(name, status, detail=""):
    print("RESULT", name, status, detail)


def memory(label, collect=False):
    if collect:
        gc.collect()
    free = gc.mem_free()
    print("MEMORY", label, "free", free, "allocated", gc.mem_alloc(), "collected", collect)
    return free


def make_display():
    displayio.release_displays()
    matrix = rgbmatrix.RGBMatrix(
        width=WIDTH,
        height=HEIGHT,
        bit_depth=BIT_DEPTH,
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
    bitmap = displayio.Bitmap(WIDTH, HEIGHT, 4)
    palette = displayio.Palette(4)
    palette[0] = 0x000000
    palette[1] = 0x400000
    palette[2] = 0x004000
    palette[3] = 0x000040
    group = displayio.Group()
    group.append(displayio.TileGrid(bitmap, pixel_shader=palette))
    display.root_group = group
    return display, bitmap


def draw_number(bitmap, value, x, y, color):
    text = "%02d" % min(max(value, 0), 99)
    for character in text:
        for row, bits in enumerate(DIGITS[character]):
            for column in range(3):
                if bits & (1 << (2 - column)):
                    bitmap[x + column, y + row] = color
        x += 4


def validate_snapshot(value):
    if not isinstance(value, dict) or set(value) != {"version", "clock", "services"}:
        raise ValueError("snapshot keys")
    if value["version"] != 1:
        raise ValueError("snapshot version")
    clock = value["clock"]
    if not isinstance(clock, dict) or set(clock) != {"referenceAt", "utcOffsetSeconds"}:
        raise ValueError("clock")
    services = value["services"]
    if not isinstance(services, dict) or set(services) != set(SERVICE_NAMES):
        raise ValueError("services")
    count = 0
    for name in SERVICE_NAMES:
        outcome = services[name]
        if not isinstance(outcome, dict) or set(outcome) != {"state", "reasons", "departures"}:
            raise ValueError("service outcome")
        departures = outcome["departures"]
        if not isinstance(departures, list) or len(departures) > 3:
            raise ValueError("departures")
        for departure in departures:
            if not isinstance(departure, dict):
                raise ValueError("departure")
            if set(departure) != {"departureAt", "source", "validatedAt", "validUntil", "flags"}:
                raise ValueError("departure keys")
            count += 1
    return count


def render_snapshot(bitmap, value):
    for y in range(HEIGHT):
        for x in range(WIDTH):
            bitmap[x, y] = 0
    reference = value["clock"]["referenceAt"]
    for service_index, name in enumerate(SERVICE_NAMES):
        for departure_index, departure in enumerate(value["services"][name]["departures"]):
            minutes = max(0, (departure["departureAt"] - reference) // 60)
            draw_number(bitmap, minutes, departure_index * 14 + 2, service_index * 10 + 2, service_index + 1)


def read_snapshot(session, url, key, timeout=5):
    response = None
    body = bytearray()
    try:
        response = session.get(
            url,
            timeout=timeout,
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
        validate_snapshot(value)
        return value, len(body)
    finally:
        if response is not None:
            response.close()


def expect_success(name, session, url):
    start = time.monotonic_ns()
    try:
        value, size = read_snapshot(session, url, SYNTHETIC_KEY)
        elapsed = (time.monotonic_ns() - start) // 1000000
        report(name, "PASS", "bytes=%d elapsed_ms=%d" % (size, elapsed))
        return value
    except Exception as error:
        report(name, "FAIL", repr(error))
        return None


def expect_failure(name, session, url, timeout=5):
    start = time.monotonic_ns()
    try:
        read_snapshot(session, url, SYNTHETIC_KEY, timeout=timeout)
        elapsed = (time.monotonic_ns() - start) // 1000000
        report(name, "FAIL", "unexpected success elapsed_ms=%d" % elapsed)
    except Exception as error:
        elapsed = (time.monotonic_ns() - start) // 1000000
        report(name, "PASS", "elapsed_ms=%d error=%r" % (elapsed, error))
        return elapsed
    return None


def main():
    initial_tick = supervisor.ticks_ms()
    print("Beacon issue #36 board probe")
    print("PIN sys", sys.implementation)
    print("PIN board_id", board.board_id)
    print("PIN requests", getattr(adafruit_requests, "__version__", "unknown"), getattr(adafruit_requests, "__repo__", "unknown"))
    print("PIN connection_manager", getattr(adafruit_connection_manager, "__version__", "unknown"), getattr(adafruit_connection_manager, "__repo__", "unknown"))
    print("PIN matrix", WIDTH, HEIGHT, BIT_DEPTH)
    print("PIN initial_ticks_ms", initial_tick)

    display, bitmap = make_display()
    memory("after_display_imports", True)

    if not wifi.radio.connected:
        ssid = os.getenv("CIRCUITPY_WIFI_SSID")
        password = os.getenv("CIRCUITPY_WIFI_PASSWORD")
        if not ssid or not password:
            raise RuntimeError("Wi-Fi settings missing")
        wifi.radio.connect(ssid, password)
    print("NETWORK connected", wifi.radio.ipv4_address)
    memory("after_wifi", True)

    probe_url = os.getenv("BEACON_PROBE_URL")
    if not probe_url:
        raise RuntimeError("BEACON_PROBE_URL missing")
    pool = socketpool.SocketPool(wifi.radio)
    with open("/gts-root-r4.pem", "r") as root_file:
        probe_context = ssl.create_default_context()
        probe_context.load_verify_locations(cadata=root_file.read())
    session = adafruit_requests.Session(pool, probe_context)

    value = expect_success("max_snapshot_fetch", session, probe_url + "/valid-max")
    for path in (
        "oversized",
        "unknown-length",
        "chunked",
        "truncated",
        "malformed",
        "gzip",
        "html",
        "wrong-version",
    ):
        expect_failure("reject_" + path, session, probe_url + "/" + path)

    stall_ms = expect_failure("bounded_stall", session, probe_url + "/stall", timeout=2)
    if stall_ms is not None:
        report("stall_under_5s", "PASS" if stall_ms <= 5000 else "FAIL", "elapsed_ms=%d" % stall_ms)

    if value is not None:
        memory("max_before_render", False)
        render_snapshot(bitmap, value)
        report("max_snapshot_render", "PASS", "departures=%d" % validate_snapshot(value))
        value = None
        memory("max_after_release", True)

    minimum_free = gc.mem_free()
    stable = True
    for cycle in range(20):
        try:
            value, size = read_snapshot(session, probe_url + "/valid-max", SYNTHETIC_KEY)
            render_snapshot(bitmap, value)
            value = None
            current = memory("cycle_%02d" % (cycle + 1), True)
            minimum_free = min(minimum_free, current)
        except Exception as error:
            stable = False
            report("repeat_cycle_%02d" % (cycle + 1), "FAIL", repr(error))
            break
    report(
        "repeated_cycles",
        "PASS" if stable else "FAIL",
        "cycles=20 sampled_min_free=%d" % minimum_free,
    )

    authorized = os.getenv("BEACON_PRODUCTION_AUTHORIZED") == "1"
    production_key = os.getenv("BEACON_PRODUCTION_DEVICE_KEY")
    if authorized and production_key:
        production_session = adafruit_requests.Session(pool, ssl.create_default_context())
        start = time.monotonic_ns()
        try:
            production, size = read_snapshot(production_session, PRODUCTION_URL, production_key, timeout=5)
            elapsed = (time.monotonic_ns() - start) // 1000000
            render_snapshot(bitmap, production)
            report("production_dns_chain_sni_snapshot", "PASS", "bytes=%d elapsed_ms=%d" % (size, elapsed))
        except Exception as error:
            elapsed = (time.monotonic_ns() - start) // 1000000
            report("production_dns_chain_sni_snapshot", "FAIL", "elapsed_ms=%d error=%r" % (elapsed, error))
    else:
        report("production_dns_chain_sni_snapshot", "SKIP", "explicit authorization/key absent")

    elapsed_ticks = ticks_diff(supervisor.ticks_ms(), initial_tick)
    deadline = ticks_add(initial_tick, 75000)
    while ticks_diff(supervisor.ticks_ms(), deadline) < 0:
        time.sleep(0.25)
    final_tick = supervisor.ticks_ms()
    elapsed_ticks = ticks_diff(final_tick, initial_tick)
    crossed_initial_wrap = initial_tick > final_tick
    report(
        "ticks_initial_wrap",
        "PASS" if crossed_initial_wrap and elapsed_ticks >= 75000 else "FAIL",
        "start=%d end=%d elapsed=%d crossed=%s" % (initial_tick, final_tick, elapsed_ticks, crossed_initial_wrap),
    )
    print("PROBE COMPLETE")


try:
    main()
except Exception as fatal:
    report("probe", "FATAL", repr(fatal))
    raise
