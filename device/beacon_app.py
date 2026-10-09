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
           0x000040, 0x804000, 0x404000, 0x404040,
           0x182868, 0x1C3474, 0x645400, 0x682000, 0x1C1C1C, 0x383838)
RED, GREEN, WHITE, BLUE, AMBER, BUS_YELLOW, DIM = range(1, 8)
COOL, RAIN, SUN, HOT, DIM_GRAY, TEXT_GRAY = range(8, 14)
MAX_BODY = 8192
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
    _shape(snapshot, ('version', 'clock', 'services', 'weather'))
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

    weather = snapshot['weather']
    if not isinstance(weather, dict):
        raise ValueError('Invalid weather')
    required = {'state', 'provider', 'units', 'checkedAt', 'expiresAt', 'periods'}
    if set(weather) not in (required, required | {'sourceUpdatedAt'}):
        raise ValueError('Invalid weather shape')
    if weather['state'] not in ('available', 'stale', 'partial', 'unavailable'):
        raise ValueError('Invalid weather state')
    if weather['provider'] != 'nws':
        raise ValueError('Invalid weather provider')
    _shape(weather['units'], ('temperature', 'precipitation'))
    if weather['units'] != {'temperature': 'fahrenheit', 'precipitation': 'percent'}:
        raise ValueError('Invalid weather units')
    _integer(weather['checkedAt'])
    _integer(weather['expiresAt'])
    if weather['checkedAt'] > clock['referenceAt']:
        raise ValueError('Future weather check')
    if 'sourceUpdatedAt' in weather:
        _integer(weather['sourceUpdatedAt'])
        if weather['sourceUpdatedAt'] > weather['checkedAt']:
            raise ValueError('Future weather source')
    periods = weather['periods']
    if (not isinstance(periods, list) or len(periods) > 48
            or (weather['state'] == 'unavailable') != (len(periods) == 0)):
        raise ValueError('Invalid weather periods')
    if weather['state'] != 'unavailable' and weather['expiresAt'] <= clock['referenceAt']:
        raise ValueError('Expired weather')
    previous_end = None
    for period in periods:
        _shape(period, ('startAt', 'endAt', 'temperature', 'precipitation'))
        _integer(period['startAt'])
        _integer(period['endAt'])
        _integer(period['temperature'], -200, 200)
        precipitation = period['precipitation']
        if precipitation is not None:
            _integer(precipitation, 0, 100)
        if (period['startAt'] % 3600 or period['endAt'] != period['startAt'] + 3600
                or period['endAt'] <= clock['referenceAt']
                or (previous_end is not None and period['startAt'] != previous_end)):
            raise ValueError('Invalid weather period')
        previous_end = period['endAt']
    return snapshot


# Compact 3x5 glyphs leave three equal eight-pixel rows below the header.
SMALL = dict(zip(
    '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ :-%?',
    ((7,5,5,5,7),(2,6,2,2,7),(7,1,7,4,7),(7,1,7,1,7),(5,5,7,1,1),
     (7,4,7,1,7),(7,4,7,5,7),(7,1,2,2,2),(7,5,7,5,7),(7,5,7,1,7),
     (2,5,7,5,5),(6,5,6,5,6),(7,4,4,4,7),(6,5,5,5,6),(7,4,6,4,7),
     (7,4,6,4,4),(7,4,5,5,7),(5,5,7,5,5),(7,2,2,2,7),(1,1,1,5,7),
     (5,5,6,5,5),(4,4,4,4,7),(5,7,7,5,5),(5,7,7,7,5),(7,5,5,5,7),
     (7,5,7,4,4),(7,5,5,7,1),(6,5,6,5,5),(7,4,7,1,7),(7,2,2,2,2),
     (5,5,5,5,7),(5,5,5,5,2),(5,5,7,7,5),(5,5,2,5,5),(5,5,2,2,2),
     (7,1,2,4,7),(0,0,0,0,0),(0,2,0,2,0),(0,0,7,0,0),
     (5,1,2,4,5),(6,1,2,0,2))))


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


def _local_seconds(seconds):
    # Current US rules (2007 onward), evaluated per instant rather than reusing
    # the snapshot's one-instant UTC offset across a DST transition.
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
    return seconds + (-14400 if start <= seconds < end else -18000)


def _local_time(seconds):
    local = _local_seconds(seconds)
    hour = (local // 3600) % 24
    return '%d:%02d%s' % (hour % 12 or 12, local // 60 % 60, 'A' if hour < 12 else 'P')


def _local_date(seconds):
    day = _local_seconds(seconds) // 86400
    year = 1970 + day * 400 // 146097
    while _days(year + 1, 1, 1) <= day:
        year += 1
    while _days(year, 1, 1) > day:
        year -= 1
    month = 1
    while month < 12 and _days(year, month + 1, 1) <= day:
        month += 1
    date = day - _days(year, month, 1) + 1
    weekday = ('THU', 'FRI', 'SAT', 'SUN', 'MON', 'TUE', 'WED')[day % 7]
    name = ('JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN',
            'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC')[month - 1]
    return '%s %s %d' % (weekday, name, date)


DISPLAY_SERVICES = (
    ('green_b_inbound', 'GREEN B', GREEN),
    ('65_inbound', 'BUS 65', BUS_YELLOW),
)
DISPLAY_SCREEN_DURATIONS_MS = (8000, 8000, 12000)
POLL_MS = 30000
TRANSIENT_BACKOFF_MS = (30000, 60000, 120000, 240000, 300000)
MAX_JITTER_MS = 3000
CONFIG_RETRY_MS = 600000
CLOCK_MARGIN_SECONDS = 3
MAX_CLOCK_JUMP_SECONDS = 60
OLD_DATA_GRACE_SECONDS = 120
TICKS_PERIOD = 1 << 29


def _ticks_since(now, then):
    """Return forward elapsed ticks across the CircuitPython tick wrap."""
    return (now - then) % TICKS_PERIOD


def _validity_expiry(snapshot, service):
    accepted_at = snapshot['clock']['referenceAt'] + CLOCK_MARGIN_SECONDS
    expiries = [departure['validUntil'] for departure in service['departures']
                if (departure['departureAt'] > accepted_at
                    and departure['validUntil'] < departure['departureAt'])]
    return min(expiries) if expiries else None


def _message_frame(lines, color):
    pixels = bytearray(WIDTH * HEIGHT)
    start_y = 13 if len(lines) == 1 else 9
    for index, text in enumerate(lines):
        _small(pixels, text, (WIDTH - (len(text) * 4 - 1)) // 2,
               start_y + index * 8, color)
    return pixels


def _offline_frame():
    return _message_frame(('OFFLINE',), RED)


def _configuration_frame():
    return _message_frame(('CHECK', 'SETTINGS'), AMBER)


def _centered_small(pixels, text, left, width, y, color):
    text_width = len(text) * 4 - 1
    _small(pixels, text, left + (width - text_width) // 2, y, color)


WEATHER_ICONS = {
    'sun': (0b01010, 0b00100, 0b01110, 0b00100, 0b01010),
    'moon': (0b01110, 0b11000, 0b11000, 0b11000, 0b01110),
    'cloud': (0b00000, 0b01110, 0b11111, 0b11111, 0b00000),
    'rain': (0b01110, 0b11111, 0b00000, 0b01010, 0b01010),
}


def _weather_icon(pixels, icon, x, y, color):
    for row, bits in enumerate(icon):
        for column in range(5):
            if bits & (1 << (4 - column)):
                pixels[(y + row) * WIDTH + x + column] = color


def _heat_color(temperature):
    if temperature >= 85:
        return HOT
    if temperature >= 75:
        return AMBER
    if temperature >= 50:
        return WHITE
    return COOL


def _icon_for(precipitation, hour):
    if precipitation is None:
        return WEATHER_ICONS['cloud'], TEXT_GRAY
    if precipitation >= 40:
        return WEATHER_ICONS['rain'], RAIN
    if precipitation <= 20:
        name = 'moon' if hour >= 19 or hour < 6 else 'sun'
        return WEATHER_ICONS[name], SUN
    return WEATHER_ICONS['cloud'], WHITE


# Local windows: label, start hour, end hour, representative temperature hour.
WEATHER_WINDOWS = (('AM', 7, 10, 8), ('MID', 10, 14, 12),
                   ('PM', 14, 19, 16), ('EVE', 19, 23, 20))


def _weather_windows(periods, now):
    local_now = _local_seconds(now)
    day = local_now // 86400
    hour = local_now % 86400 // 3600
    if hour < 10:
        slots = ((day, 0), (day, 1), (day, 2))
    elif hour < 14:
        slots = ((day, 1), (day, 2), (day, 3))
    elif hour < 19:
        slots = ((day, 2), (day, 3), (day + 1, 0))
    else:
        slots = ((day + 1, 0), (day + 1, 1), (day + 1, 2))
    columns = []
    for slot_day, index in slots:
        label, start, end, target = WEATHER_WINDOWS[index]
        candidates = []
        for period in periods:
            local = _local_seconds(period['startAt'])
            if (period['endAt'] > now and local // 86400 == slot_day
                    and start <= local % 86400 // 3600 < end):
                candidates.append((local % 86400 // 3600, period))
        temperature = None
        if candidates:
            # Use the target hour, or the next remaining hour once it has passed.
            # CircuitPython's next() takes a single argument; find the target
            # hour (or the next remaining one) with an explicit loop.
            representative = None
            for candidate_hour, candidate in candidates:
                if candidate_hour >= target:
                    representative = candidate
                    break
            if representative is not None:
                temperature = representative['temperature']
        expected_start = max(start, hour) if slot_day == day else start
        complete = (len(candidates) == end - expected_start
                    and all(p['precipitation'] is not None for _, p in candidates))
        # A missing hour could contain the peak; don't present a partial maximum
        # as the window's rain chance.
        precipitation = max(p['precipitation'] for _, p in candidates) if complete else None
        columns.append((label, target, temperature, precipitation))
    return columns


def _weather_frame(snapshot, now):
    pixels = bytearray(WIDTH * HEIGHT)
    weather = snapshot['weather']
    columns = _weather_windows(weather['periods'], now)
    unavailable = (weather['state'] == 'unavailable'
                   or now >= weather['expiresAt']
                   or all(temperature is None and rain is None
                          for _, _, temperature, rain in columns))
    if unavailable:
        _centered_small(pixels, 'NO WEATHER', 0, WIDTH, 14, RED)
        return pixels

    stale = weather['state'] == 'stale' or now >= weather['checkedAt'] + 3600
    status_width = WIDTH if stale else WIDTH // 2 if weather['state'] == 'partial' else 0
    pixels[:status_width] = bytes([AMBER]) * status_width

    for index, (label, hour, temperature, precipitation) in enumerate(columns):
        left = index * 22
        width = 20 if index == 2 else 21
        icon, icon_color = _icon_for(precipitation, hour)
        _weather_icon(pixels, icon, left + (width - 5) // 2, 1, icon_color)
        _centered_small(pixels, label, left, width, 7, WHITE)

        color = TEXT_GRAY if temperature is None else _heat_color(temperature)
        text = '-' if temperature is None else '%dF' % temperature
        _centered_small(pixels, text, left, width, 16, color)

        chance = '-' if precipitation is None else '%d%%' % precipitation
        chance_color = RAIN if precipitation is not None and precipitation >= 40 else TEXT_GRAY
        _centered_small(pixels, chance, left, width, 26, chance_color)
    return pixels


def _service_frame(snapshot, service_index, now):
    pixels = bytearray(WIDTH * HEIGHT)
    key, label, header_color = DISPLAY_SERVICES[service_index]
    service = snapshot['services'][key]
    expiry = (_validity_expiry(snapshot, service)
              if service['state'] == 'available' else None)
    if expiry is not None and now >= expiry + OLD_DATA_GRACE_SECONDS:
        return _offline_frame()

    _small(pixels, label, 1, 1, header_color)
    _small(pixels, 'IN', 56, 1, header_color)
    if service['state'] != 'available':
        lines = ('NO DEPARTURES', 'NEXT 90 MIN') if service['state'] == 'empty' else ('NO DATA FOR', 'THIS LINE')
        for y, text in zip((13, 21), lines):
            _small(pixels, text, (WIDTH - (len(text)*4-1))//2, y, WHITE)
        return pixels

    old = expiry is not None and now >= expiry
    departures = [d for d in service['departures'] if d['departureAt'] > now]
    for row, departure in enumerate(departures[:2] if old else departures):
        y = 8 + row * 8
        minutes = (departure['departureAt'] - now) // 60
        _small(pixels, '%d MIN' % minutes, 3, y, WHITE)
        text = _local_time(departure['departureAt'])
        _small(pixels, text, 40, y, WHITE)
        color = AMBER if departure['source'] == 'scheduled' else BLUE
        for bar_y in range(y, y + 5):
            pixels[bar_y * WIDTH:bar_y * WIDTH + 2] = bytes([color]) * 2
    if old:
        text = 'OLD DATA'
        _small(pixels, text, (WIDTH - (len(text) * 4 - 1)) // 2, 25, AMBER)
    return pixels


class Controller:
    """Render Services and schedule self-healing production requests.

    Outcomes contain status, headers, and raw body bytes, or a redacted failure
    marker. ``next_fetch_in_ms`` is the remaining wait as of the last step and
    is None while a synchronous request is pending.
    """

    def __init__(self):
        self._frame = starting_frame()
        self._snapshot = None
        self._last_step_ms = None
        self._uptime_ms = 0
        self._anchor_elapsed_ms = 0
        self._poll_elapsed_ms = 0
        self._cycle_elapsed_ms = 0
        self._service_index = 0
        self._render_key = None
        self._fetch_pending = False
        self._initial_attempted = False
        self._exhausted = set()
        self._wait_remaining_ms = None
        self._failure_count = 0
        self._last_failure_delay_ms = 0
        self._jitter_seed = None
        self._configuration = False
        self.next_fetch_in_ms = 0
        self.accepted = None
        self.status = 'starting'
        self.diagnostic_reason = 'starting'

    @property
    def uptime_seconds(self):
        return self._uptime_ms // 1000

    @property
    def accepted_age_seconds(self):
        return None if self._snapshot is None else self._anchor_elapsed_ms // 1000

    def _current_seconds(self):
        return (self._snapshot['clock']['referenceAt'] + CLOCK_MARGIN_SECONDS
                + self._anchor_elapsed_ms // 1000)

    def _accept(self, snapshot):
        first = self._snapshot is None
        if not first:
            reference = snapshot['clock']['referenceAt']
            if (reference < self._snapshot['clock']['referenceAt']
                    or reference > self._current_seconds() + MAX_CLOCK_JUMP_SECONDS):
                return False
        self._snapshot = snapshot
        self._anchor_elapsed_ms = 0
        self._poll_elapsed_ms = 0
        if first:
            self._cycle_elapsed_ms = 0
            self._service_index = 0
        self._render_key = None
        now = self._current_seconds()
        self._exhausted = {
            key for key, _label, _color in DISPLAY_SERVICES
            if snapshot['services'][key]['state'] == 'available'
            and not any(item['departureAt'] > now
                        for item in snapshot['services'][key]['departures'])
        }
        self._failure_count = 0
        self._last_failure_delay_ms = 0
        self._wait_remaining_ms = None
        self._configuration = False
        self.status = 'accepted'
        return True

    def _retry_after_ms(self, headers):
        if not isinstance(headers, dict):
            return None
        values = [value.strip() for name, value in headers.items()
                  if isinstance(name, str) and name.lower() == 'retry-after'
                  and isinstance(value, str)]
        if len(values) != 1:
            return None
        value = values[0]
        if not value or any(character not in '0123456789' for character in value):
            return None
        seconds = int(value)
        return seconds * 1000

    def _fail(self, outcome, now_ms):
        status = outcome.get('status') if isinstance(outcome, dict) else None
        failure = outcome.get('failure') if isinstance(outcome, dict) else None
        if status in (401, 403) or failure == 'configuration':
            self._configuration = True
            delay = CONFIG_RETRY_MS
            self.status = 'configuration'
        else:
            index = min(self._failure_count, len(TRANSIENT_BACKOFF_MS) - 1)
            base = TRANSIENT_BACKOFF_MS[index]
            jitter = (self._jitter_seed + self._failure_count * 1103) % (MAX_JITTER_MS + 1)
            delay = min(TRANSIENT_BACKOFF_MS[-1], base + jitter)
            if status == 429:
                retry_after = self._retry_after_ms(outcome.get('headers'))
                delay = max(delay, self._last_failure_delay_ms,
                            60000 if retry_after is None else retry_after)
            if self._configuration:
                delay = max(delay, CONFIG_RETRY_MS)
            self.status = 'rate_limited' if status == 429 else 'transient_failure'
        self._failure_count += 1
        self._last_failure_delay_ms = delay
        self._wait_remaining_ms = delay
        self._poll_elapsed_ms = 0

    def _render(self):
        now = self._current_seconds()
        render_key = (self._service_index, now)
        if render_key != self._render_key:
            if self._service_index < len(DISPLAY_SERVICES):
                self._frame = _service_frame(self._snapshot, self._service_index, now)
            else:
                self._frame = _weather_frame(self._snapshot, now)
            self._render_key = render_key
        newly_exhausted = False
        for key, _label, _color in DISPLAY_SERVICES:
            service = self._snapshot['services'][key]
            exhausted = (service['state'] == 'available'
                         and not any(item['departureAt'] > now
                                     for item in service['departures']))
            if exhausted and key not in self._exhausted:
                self._exhausted.add(key)
                newly_exhausted = True
        return newly_exhausted

    def step(self, now_ms, outcome=None):
        """Return (complete indexed frame, 'fetch' or None)."""
        elapsed = 0
        if self._last_step_ms is not None:
            elapsed = _ticks_since(now_ms, self._last_step_ms)
        else:
            self._jitter_seed = now_ms % (MAX_JITTER_MS + 1)
        self._last_step_ms = now_ms
        self._uptime_ms += elapsed

        if self._snapshot is not None:
            self._anchor_elapsed_ms += elapsed
            self._poll_elapsed_ms += elapsed
            cycle_length = sum(DISPLAY_SCREEN_DURATIONS_MS)
            self._cycle_elapsed_ms = (self._cycle_elapsed_ms + elapsed) % cycle_length
            cumulative_duration = 0
            for index, duration in enumerate(DISPLAY_SCREEN_DURATIONS_MS):
                cumulative_duration += duration
                if self._cycle_elapsed_ms < cumulative_duration:
                    self._service_index = index
                    break
        if self._wait_remaining_ms is not None:
            self._wait_remaining_ms = max(0, self._wait_remaining_ms - elapsed)

        if outcome is not None:
            self._fetch_pending = False
            self._poll_elapsed_ms = 0
            self.accepted = False
            try:
                snapshot = _snapshot(outcome)
            except (ValueError, TypeError, KeyError, OverflowError, UnicodeError):
                failure = outcome.get('failure') if isinstance(outcome, dict) else None
                status = outcome.get('status') if isinstance(outcome, dict) else None
                if failure in ('configuration', 'transport', 'framing'):
                    self.diagnostic_reason = failure
                elif status in (401, 403):
                    self.diagnostic_reason = 'configuration'
                elif type(status) is int and status != 200:
                    self.diagnostic_reason = 'http'
                else:
                    self.diagnostic_reason = 'contract'
                self._fail(outcome, now_ms)
            else:
                self.accepted = self._accept(snapshot)
                self.diagnostic_reason = 'accepted' if self.accepted else 'clock'
                if not self.accepted:
                    self._fail({'failure': 'clock'}, now_ms)

        immediate = False
        if self._configuration:
            if self._render_key != 'configuration':
                self._frame = _configuration_frame()
                self._render_key = 'configuration'
        elif self._snapshot is not None:
            immediate = self._render()

        action = None
        wait_due = self._wait_remaining_ms == 0
        poll_due = (self._wait_remaining_ms is None and self._snapshot is not None
                    and self._poll_elapsed_ms >= POLL_MS)
        initial_due = (self._snapshot is None and outcome is None
                       and not self._initial_attempted)
        if (not self._fetch_pending
                and (initial_due or wait_due
                     or (self._wait_remaining_ms is None and (poll_due or immediate)))):
            self._fetch_pending = True
            self._initial_attempted = True
            self._wait_remaining_ms = None
            action = 'fetch'

        if self._fetch_pending:
            self.next_fetch_in_ms = None
        elif self._wait_remaining_ms is not None:
            self.next_fetch_in_ms = self._wait_remaining_ms
        elif self._snapshot is not None:
            self.next_fetch_in_ms = max(0, POLL_MS - self._poll_elapsed_ms)
        else:
            self.next_fetch_in_ms = 0
        return self._frame, action
