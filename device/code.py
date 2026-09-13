"""Production CircuitPython entry point for Beacon's display shell."""

import time

import board
import displayio
import framebufferio
import rgbmatrix

from beacon_app import HEIGHT, WIDTH, Controller

BIT_DEPTH = 2
PALETTE = (0x000000, 0x400000)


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
    frame, _action = controller.step(0)
    copy_frame(bitmap, frame)
    print("BEACON_STATE STARTING")
    while True:
        time.sleep(1)


main()
