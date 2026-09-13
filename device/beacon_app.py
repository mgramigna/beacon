"""Hardware-independent Beacon application controller and pixel renderer."""

WIDTH = 64
HEIGHT = 32
BLACK = 0
STARTING_COLOR = 1

# Five-by-seven glyphs, one bit per pixel. Production states share this tiny
# renderer so host tests can verify the exact pixels shown by the device.
GLYPHS = {
    "A": (14, 17, 17, 31, 17, 17, 17),
    "G": (14, 17, 16, 23, 17, 17, 15),
    "I": (31, 4, 4, 4, 4, 4, 31),
    "N": (17, 25, 21, 19, 17, 17, 17),
    "R": (30, 17, 17, 30, 20, 18, 17),
    "S": (15, 16, 16, 14, 1, 1, 30),
    "T": (31, 4, 4, 4, 4, 4, 4),
}


def _draw_text(pixels, text, x, y, color):
    """Draw text into a row-major one-byte-per-pixel frame."""
    for character in text:
        glyph = GLYPHS[character]
        for row, bits in enumerate(glyph):
            offset = (y + row) * WIDTH + x
            for column in range(5):
                if bits & (1 << (4 - column)):
                    pixels[offset + column] = color
        x += 6


def starting_frame():
    """Return the complete deterministic 64x32 STARTING frame."""
    pixels = bytearray(WIDTH * HEIGHT)
    text = "STARTING"
    text_width = len(text) * 6 - 1
    _draw_text(pixels, text, (WIDTH - text_width) // 2, 12, STARTING_COLOR)
    return pixels


class Controller:
    """Beacon's hardware-independent application boundary."""

    def __init__(self):
        self._frame = starting_frame()

    def step(self, now_ms):
        """Return the visible frame and requested action for simulated time."""
        del now_ms
        return self._frame, None
