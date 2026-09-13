"""Production CircuitPython entry point for Beacon's first snapshot display."""

import gc
import time

import board
import displayio
import framebufferio
import rgbmatrix
from adafruit_ticks import ticks_ms

from beacon_app import HEIGHT, WIDTH, PALETTE, Controller
from beacon_network import fetch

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


def copy_frame(bitmap, frame):
    """Copy a complete row-major controller frame to the RGB matrix bitmap."""
    for index, color in enumerate(frame):
        bitmap[index % WIDTH, index // WIDTH] = color


def main():
    bitmap = make_display()
    controller = Controller()
    frame, action = controller.step(ticks_ms())
    copy_frame(bitmap, frame)
    shown_frame = frame
    print("BEACON_STATE STARTING")
    if action == "fetch":
        started = time.monotonic()
        outcome = fetch()
        frame, _action = controller.step(ticks_ms(), outcome)
        copy_frame(bitmap, frame)
        shown_frame = frame
        print("BEACON_FETCH", "ACCEPTED" if controller.accepted else "REJECTED",
              "elapsed_ms", int((time.monotonic() - started) * 1000))
        outcome = None
        gc.collect()
        print("BEACON_MEMORY free", gc.mem_free())
    # Networking remains one-shot at this milestone, but the accepted snapshot
    # continuously alternates between its two selected Service screens.
    while True:
        frame, _action = controller.step(ticks_ms())
        if frame is not shown_frame:
            copy_frame(bitmap, frame)
            shown_frame = frame
        time.sleep(0.1)


main()
