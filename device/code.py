"""Production CircuitPython entry point for Beacon's first snapshot display."""

import gc
import time

import board
import displayio
import framebufferio
import rgbmatrix
import wifi
from adafruit_ticks import ticks_ms

from beacon_app import HEIGHT, WIDTH, PALETTE, Controller
from beacon_network import fetch
from beacon_diagnostics import open_journal

BIT_DEPTH = 2


def make_display():
    """Initialize the proven MatrixPortal S3 64x32 display configuration."""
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
    bitmap = displayio.Bitmap(WIDTH, HEIGHT, len(PALETTE))
    palette = displayio.Palette(len(PALETTE))
    for index, color in enumerate(PALETTE):
        palette[index] = color
    group = displayio.Group()
    group.append(displayio.TileGrid(bitmap, pixel_shader=palette))
    display.root_group = group
    return bitmap


def copy_frame(bitmap, frame, shown=None):
    """Copy a complete row-major controller frame to the RGB matrix bitmap.

    Only pixels that differ from the shown frame are written, so small updates
    such as colon blinks touch only a fraction of the panel.
    """
    for index, color in enumerate(frame):
        if shown is None or shown[index] != color:
            bitmap[index % WIDTH, index // WIDTH] = color


def main():
    bitmap = make_display()
    controller = Controller()
    try:
        journal = open_journal()
        journal.dump()
    except Exception:
        journal = None
    frame, action = controller.step(ticks_ms())
    copy_frame(bitmap, frame)
    shown_frame = frame
    print("BEACON_STATE STARTING")
    while True:
        if action == "fetch":
            started = time.monotonic()
            outcome = fetch()
            frame, action = controller.step(ticks_ms(), outcome)
            elapsed_ms = int((time.monotonic() - started) * 1000)
            print("BEACON_FETCH", "ACCEPTED" if controller.accepted else "REJECTED",
                  "state", controller.status,
                  "reason", controller.diagnostic_reason,
                  "elapsed_ms", elapsed_ms,
                  "next_ms", controller.next_fetch_in_ms)
            # Release the body before allocating any diagnostic record.
            http_status = outcome.get('status')
            stage = outcome.get('stage')
            error = outcome.get('error')
            outcome = None
            gc.collect()
            free_bytes = gc.mem_free()
            print("BEACON_MEMORY free", free_bytes)
            if journal is not None:
                try:
                    try:
                        connected = wifi.radio.connected
                    except Exception:
                        connected = None
                    metadata = {'status': http_status, 'stage': stage, 'error': error}
                    journal.record(controller, metadata, elapsed_ms, free_bytes, connected)
                    journal.report()
                except Exception:
                    # Diagnostic allocation/reporting must not stop recovery.
                    pass
        else:
            frame, action = controller.step(ticks_ms())
        if journal is not None:
            try:
                journal.tick(controller.uptime_seconds)
            except Exception:
                pass
        if frame is not shown_frame:
            copy_frame(bitmap, frame, shown_frame)
            shown_frame = frame
        time.sleep(0.1)


main()
