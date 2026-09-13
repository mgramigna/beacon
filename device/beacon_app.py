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


# Palette indices are the adapter contract; two-bit refers to RGB depth, not
# the number of indexed colors. Values are intentionally sparse and dim for
# the indoor panel. Keep STARTING's original red unchanged.
PALETTE = (0x000000, 0x400000, 0x004000, 0x808080,
           0x000040, 0x804000, 0x404000, 0x404040)
RED, GREEN, WHITE, BLUE, AMBER, BUS_YELLOW, DIM = range(1, 8)
MAX_BODY = 4096
SERVICES = ('green_b_inbound', 'green_b_outbound', '65_inbound')
REASONS = ('estimated', 'scheduled', 'stale', 'delayed_uncertain',
           'realtime_unavailable', 'lookup_failed', 'invalid_records')


def validate_headers(status, headers):
    """Validate framing before reading; return byte length or raise ValueError.

    Header names are case insensitive. Even identity content encoding is
    rejected: the endpoint must send an unencoded, length-delimited JSON body.
    """
    if type(status) is not int or status != 200 or not isinstance(headers, dict):
        raise ValueError('Invalid response')
    normalized = {}
    for name, value in headers.items():
        if not isinstance(name, str) or not isinstance(value, str):
            raise ValueError('Invalid headers')
        name = name.lower()
        if name in normalized:
            raise ValueError('Duplicate header')
        normalized[name] = value.strip()
    if 'transfer-encoding' in normalized or 'content-encoding' in normalized:
        raise ValueError('Encoded response')
    media = normalized.get('content-type', '').lower().split(';')
    if media[0].strip() != 'application/json':
        raise ValueError('Unsupported media')
    if len(media) > 2 or (len(media) == 2 and
                         media[1].strip() not in ('charset=utf-8', 'charset="utf-8"')):
        raise ValueError('Unsupported charset')
    length = normalized.get('content-length', '')
    if not length or any(c not in '0123456789' for c in length) or len(length) > 10:
        raise ValueError('Invalid length')
    length = int(length)
    if not 0 < length <= MAX_BODY:
        raise ValueError('Invalid length')
    return length


def _shape(value, keys):
    if not isinstance(value, dict) or set(value) != set(keys):
        raise ValueError('Invalid shape')


def _integer(value, low=-8640000000000, high=8640000000000):
    if type(value) is not int or not low <= value <= high:
        raise ValueError('Invalid integer')


def _choices(values, choices):
    if (not isinstance(values, list) or len(values) > len(choices)
            or any(not isinstance(v, str) or v not in choices for v in values)
            or len(set(values)) != len(values)):
        raise ValueError('Invalid qualifiers')


def _snapshot(outcome):
    import json

    length = validate_headers(outcome['status'], outcome['headers'])
    body = outcome['body']
    if not isinstance(body, (bytes, bytearray)) or len(body) != length:
        raise ValueError('Invalid body length')
    snapshot = json.loads(body.decode('utf-8'))
    _shape(snapshot, ('version', 'clock', 'services'))
    _integer(snapshot['version'], 1, 1)
    clock = snapshot['clock']
    _shape(clock, ('referenceAt', 'utcOffsetSeconds'))
    _integer(clock['referenceAt'])
    _integer(clock['utcOffsetSeconds'], -86400, 86400)
    _shape(snapshot['services'], SERVICES)
    for service in snapshot['services'].values():
        _shape(service, ('state', 'reasons', 'departures'))
        if service['state'] not in ('available', 'empty', 'unavailable'):
            raise ValueError('Invalid state')
        _choices(service['reasons'], REASONS)
        departures = service['departures']
        if (not isinstance(departures, list) or len(departures) > 3
                or (service['state'] == 'available') != bool(departures)):
            raise ValueError('Invalid departures')
        previous = clock['referenceAt']
        for departure in departures:
            _shape(departure, ('departureAt', 'source', 'validatedAt', 'validUntil', 'flags'))
            for field in ('departureAt', 'validatedAt', 'validUntil'):
                _integer(departure[field])
            if departure['source'] not in ('predicted', 'estimated', 'scheduled'):
                raise ValueError('Invalid source')
            _choices(departure['flags'], ('stale', 'delayed_uncertain'))
            if not previous <= departure['departureAt'] <= clock['referenceAt'] + 5400:
                raise ValueError('Invalid horizon or order')
            if not departure['validatedAt'] <= clock['referenceAt'] < departure['validUntil']:
                raise ValueError('Ineligible source')
            previous = departure['departureAt']
    return snapshot


# Compact 3x5 glyphs leave three equal eight-pixel rows below the header.
SMALL = dict(zip(
    '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ :',
    ((7,5,5,5,7),(2,6,2,2,7),(7,1,7,4,7),(7,1,7,1,7),(5,5,7,1,1),
     (7,4,7,1,7),(7,4,7,5,7),(7,1,2,2,2),(7,5,7,5,7),(7,5,7,1,7),
     (2,5,7,5,5),(6,5,6,5,6),(7,4,4,4,7),(6,5,5,5,6),(7,4,6,4,7),
     (7,4,6,4,4),(7,4,5,5,7),(5,5,7,5,5),(7,2,2,2,7),(1,1,1,5,7),
     (5,5,6,5,5),(4,4,4,4,7),(5,7,7,5,5),(5,7,7,7,5),(7,5,5,5,7),
     (7,5,7,4,4),(7,5,5,7,1),(6,5,6,5,5),(7,4,7,1,7),(7,2,2,2,2),
     (5,5,5,5,7),(5,5,5,5,2),(5,5,7,7,5),(5,5,2,5,5),(5,5,2,2,2),
     (7,1,2,4,7),(0,0,0,0,0),(0,2,0,2,0))))


def _small(pixels, text, x, y, color):
    for character in text:
        for row, bits in enumerate(SMALL[character]):
            for column in range(3):
                if bits & (4 >> column):
                    pixels[(y + row) * WIDTH + x + column] = color
        x += 4


def _days(year, month, day):
    # Proleptic Gregorian civil date to Unix day, no RTC or host timezone.
    year -= month <= 2
    era = year // 400
    y = year - era * 400
    m = month + (-3 if month > 2 else 9)
    return era * 146097 + y * 365 + y // 4 - y // 100 + (153*m+2)//5 + day - 1 - 719468


def _local_time(seconds):
    # Current US rules (2007 onward), evaluated at each departure, not referenceAt.
    day = seconds // 86400
    year = 1970 + day * 400 // 146097
    while _days(year + 1, 1, 1) <= day:
        year += 1
    while _days(year, 1, 1) > day:
        year -= 1
    march = _days(year, 3, 1)
    november = _days(year, 11, 1)
    start = (march + (6 - (march + 3) % 7) % 7 + 7) * 86400 + 7 * 3600
    end = (november + (6 - (november + 3) % 7) % 7) * 86400 + 6 * 3600
    local = seconds + (-14400 if start <= seconds < end else -18000)
    hour = (local // 3600) % 24
    return '%d:%02d%s' % (hour % 12 or 12, local // 60 % 60, 'A' if hour < 12 else 'P')


DISPLAY_SERVICES = (
    ('green_b_inbound', 'GREEN B', GREEN),
    ('65_inbound', 'BUS 65', BUS_YELLOW),
)
CYCLE_MS = 8000
TICKS_PERIOD = 1 << 29


def _ticks_since(now, then):
    return (now - then) % TICKS_PERIOD


def _service_frame(snapshot, service_index):
    pixels = bytearray(WIDTH * HEIGHT)
    key, label, header_color = DISPLAY_SERVICES[service_index]
    _small(pixels, label, 1, 1, header_color)
    _small(pixels, 'IN', 56, 1, header_color)
    service = snapshot['services'][key]
    if service['state'] != 'available':
        lines = ('NO DEPARTURES', 'NEXT 90 MIN') if service['state'] == 'empty' else ('NO DATA FOR', 'THIS LINE')
        for y, text in zip((13, 21), lines):
            _small(pixels, text, (WIDTH - (len(text)*4-1))//2, y, WHITE)
        return pixels
    now = snapshot['clock']['referenceAt'] + 3
    departures = [d for d in service['departures'] if d['departureAt'] > now]
    for row, departure in enumerate(departures):
        y = 8 + row * 8
        minutes = (departure['departureAt'] - now) // 60
        _small(pixels, '%d MIN' % minutes, 3, y, WHITE)
        text = _local_time(departure['departureAt'])
        _small(pixels, text, 40, y, WHITE)
        color = AMBER if departure['source'] == 'scheduled' else BLUE
        for bar_y in range(y, y + 5):
            pixels[bar_y * WIDTH:bar_y * WIDTH + 2] = bytes([color]) * 2
    return pixels


class Controller:
    """Render two cycling Services from one accepted production snapshot.

    Outcomes contain status, headers, and raw body bytes, or a failure marker.
    accepted is None before an outcome and a bool for the last supplied outcome.
    """

    def __init__(self):
        self._frame = starting_frame()
        self._snapshot = None
        self._last_step_ms = 0
        self._cycle_elapsed_ms = 0
        self._service_index = 0
        self._requested = False
        self.accepted = None

    def step(self, now_ms, outcome=None):
        """Return (complete indexed frame, 'fetch' or None)."""
        action = None
        if not self._requested:
            self._requested = True
            if outcome is None:
                action = 'fetch'
        if outcome is not None:
            self.accepted = False
            try:
                snapshot = _snapshot(outcome)
            except (ValueError, TypeError, KeyError, OverflowError):
                pass
            else:
                self._snapshot = snapshot
                self._last_step_ms = now_ms
                self._cycle_elapsed_ms = 0
                self._service_index = 0
                self._frame = _service_frame(snapshot, 0)
                self.accepted = True
        if self._snapshot is not None:
            elapsed = _ticks_since(now_ms, self._last_step_ms)
            self._last_step_ms = now_ms
            cycle_length = CYCLE_MS * len(DISPLAY_SERVICES)
            self._cycle_elapsed_ms = (self._cycle_elapsed_ms + elapsed) % cycle_length
            service_index = self._cycle_elapsed_ms // CYCLE_MS
            if service_index != self._service_index:
                self._service_index = service_index
                self._frame = _service_frame(self._snapshot, service_index)
        return self._frame, action
