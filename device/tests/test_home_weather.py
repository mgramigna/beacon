"""Home-screen weather semantics asserted through rendered pixels, not selectors."""

from datetime import datetime
import unittest
from zoneinfo import ZoneInfo

from test_beacon_app import Controller, WIDTH, response, snapshot
from beacon_app import COOL, GLYPHS, HOT, RAIN, SMALL, SUN, WHITE

EASTERN = ZoneInfo('America/New_York')


def instant(text):
    return int(datetime.fromisoformat(text).replace(tzinfo=EASTERN).timestamp())


def forecast(now):
    value = snapshot(reference=now - 19)
    start = (now - 19) // 3600 * 3600
    periods = []
    for index in range(48):
        timestamp = start + index * 3600
        local = datetime.fromtimestamp(timestamp, EASTERN)
        # Different dates have different values even at the same local hour.
        periods.append(dict(startAt=timestamp, endAt=timestamp + 3600,
                            temperature=local.day + local.hour, precipitation=10))
    value['weather'].update(periods=periods, expiresAt=periods[-1]['endAt'])
    return value


def local_hour(period):
    return datetime.fromtimestamp(period['startAt'], EASTERN).hour


def set_chances(value, chances, default=10):
    for period in value['weather']['periods']:
        period['precipitation'] = chances.get(local_hour(period), default)


def truncate(value, count):
    periods = value['weather']['periods']
    del periods[count:]
    value['weather']['expiresAt'] = periods[-1]['endAt']


def text_mask(text, width, right=False, glyphs=SMALL, glyph_width=3):
    # Reuse only the font alphabet; build an independent occupancy mask.
    advance = glyph_width + 1
    start = width - (len(text) * advance - 1) if right else 0
    height = len(next(iter(glyphs.values())))
    grid = [[False] * width for _ in range(height)]
    for index, character in enumerate(text):
        for row, bits in enumerate(glyphs[character]):
            for bit in range(glyph_width):
                if bits & (1 << (glyph_width - 1 - bit)):
                    grid[row][start + index * advance + bit] = True
    return grid


def region(frame, left, top, width, height):
    return [[bool(frame[(top + row) * WIDTH + left + x]) for x in range(width)]
            for row in range(height)]


class HomeWeatherTest(unittest.TestCase):
    def render(self, value, at=16000):
        controller = Controller()
        controller.step(0, response(value))
        self.assertTrue(controller.accepted)
        return controller.step(at)[0]

    def assert_hero(self, frame, text):
        expected = [[False] * 24 for _ in range(7)]
        for y, line in enumerate(text_mask(text, len(text) * 6 - 1, glyphs=GLYPHS, glyph_width=5)):
            expected[y][:len(line)] = line
        for y, line in enumerate(text_mask('F', 3)):
            expected[y][len(text) * 6:len(text) * 6 + 3] = line
        self.assertEqual(region(frame, 3, 10, 24, 7), expected, text)

    def assert_range(self, frame, high, low):
        # HI over LO, right-aligned beside the hero; both or neither.
        for y, text in ((9, '' if high is None else 'HI %d' % high),
                        (16, '' if low is None else 'LO %d' % low)):
            self.assertEqual(region(frame, 32, y, 32, 5), text_mask(text, 32, right=True), text)

    def assert_line(self, frame, text, chance=''):
        self.assertEqual(region(frame, 3, 25, 41, 5), text_mask(text, 41), text)
        self.assertEqual(region(frame, 44, 25, 20, 5), text_mask(chance, 20, right=True), chance)

    def test_hero_is_current_hour_temperature(self):
        for clock, expected in (('07:30:00', 22), ('08:30:00', 23), ('09:00:00', 24),
                                ('12:59:59', 27), ('13:00:00', 28), ('17:00:00', 32)):
            with self.subTest(clock=clock):
                self.assert_hero(self.render(forecast(instant('2025-01-15T' + clock))),
                                 '%d' % expected)

    def test_sky_icon_tracks_cloud_cover_and_sunset_between_refreshes(self):
        now = instant('2025-01-15T16:30:00')
        for cover, day_colors, night_colors in (
                (24, {SUN}, {COOL}), (25, {SUN, WHITE}, {COOL, WHITE}),
                (74, {SUN, WHITE}, {COOL, WHITE}), (75, {WHITE}, {WHITE})):
            with self.subTest(cover=cover):
                value = forecast(now)
                period = value['weather']['periods'][0]
                period['skyCover'] = cover
                value['weather']['daylight'] = [dict(startAt=period['startAt'], endAt=now + 2)]
                controller = Controller()
                controller.step(0, response(value))
                for tick, expected in ((16000, day_colors), (17000, day_colors), (18000, night_colors)):
                    frame = controller.step(tick)[0]
                    self.assertEqual({frame[y * WIDTH + x] for x in range(19, 26)
                                      for y in range(10, 17)} - {0}, expected)
                    self.assert_range(frame, 38, 16)

    def test_precipitation_symbols_are_distinct_in_the_temperature_icon_slot(self):
        masks = []
        for symbol in ('rain', 'snow', 'mix'):
            value = forecast(instant('2025-01-15T07:30:00'))
            value['weather']['periods'][0]['symbol'] = symbol
            frame = self.render(value)
            mask = tuple(frame[y * WIDTH + x] for y in range(10, 17) for x in range(19, 26))
            self.assertEqual(set(mask) - {0}, {WHITE} if symbol == 'snow' else {WHITE, RAIN})
            masks.append(mask)
        self.assertEqual(len(set(masks)), 3)

    def test_hour_boundary_advances_retained_frame(self):
        now = instant('2025-01-15T10:00:00')
        controller = Controller()
        controller.step(0, response(forecast(now - 1)))
        before = controller.step(16000)[0]
        after = controller.step(17000)[0]
        self.assert_hero(before, '24')
        self.assert_hero(after, '25')
        # The 24-hour window slides too: 09:00 Jan 15 (24) leaves, 09:00 Jan 16 (25) joins.
        self.assert_range(before, 38, 16)
        self.assert_range(after, 38, 16)
        self.assert_line(after, 'NO PRECIP')

    def test_range_covers_the_next_24_hours_across_midnight(self):
        # Dec 31 19:00-23:00 is 50-54; Jan 1 00:00-18:00 is 1-19.
        frame = self.render(forecast(instant('2025-12-31T19:30:00')))
        self.assert_hero(frame, '50')
        self.assert_range(frame, 54, 1)

    def test_range_is_omitted_when_any_hour_is_missing(self):
        value = forecast(instant('2025-01-15T07:30:00'))
        truncate(value, 23)
        frame = self.render(value)
        self.assert_hero(frame, '22')
        self.assert_range(frame, None, None)

    def assert_feels(self, frame, text, color=None):
        # Below the hero, left-aligned, clear of the LO column and precipitation.
        self.assertEqual(region(frame, 3, 17, 38, 7),
                         [[False] * 38] + text_mask(text, 38) + [[False] * 38], text)
        if color is not None:
            self.assertEqual({frame[(18 + y) * WIDTH + 3 + x]
                              for y in range(5) for x in range(38)} - {0}, {color})

    def with_feels(self, feels):
        now = instant('2025-01-15T07:30:00')  # current hour temperature is 22
        value = forecast(now)
        for period in value['weather']['periods']:
            if feels is not None:
                period['feelsLike'] = feels
        return self.render(value)

    def test_feels_like_shows_below_hero_tinted_by_direction(self):
        self.assert_feels(self.with_feels(7), '7 FEEL', COOL)
        self.assert_feels(self.with_feels(-22), '-22 FEEL', COOL)
        self.assert_feels(self.with_feels(25), '25 FEEL', HOT)
        self.assert_feels(self.with_feels(19), '19 FEEL', COOL)
        self.assert_feels(self.with_feels(-99), '-99 FEEL', COOL)
        self.assert_feels(self.with_feels(120), '120 FEEL', HOT)

    def test_feels_like_is_hidden_when_close_or_unknown(self):
        # Contract extremes that cannot fit beside the LO column are hidden too.
        for feels in (None, 20, 22, 24, -100, -200):
            with self.subTest(feels=feels):
                frame = self.with_feels(feels)
                self.assert_feels(frame, '')
                self.assert_hero(frame, '22')
                self.assert_range(frame, 38, 16)

    def test_precipitation_reports_first_likely_hour_and_its_stretch_peak(self):
        now = instant('2025-01-15T07:30:00')
        value = forecast(now)
        # 20% is below the threshold; 11-12 is the first likely stretch, and
        # the later 100% belongs to a separate stretch.
        set_chances(value, {8: 20, 11: 60, 12: 90, 13: 20, 15: 100})
        self.assert_line(self.render(value), 'PRECIP 11A', '90%')

        raining = forecast(now)
        set_chances(raining, {7: 80, 8: 30, 9: 20})
        self.assert_line(self.render(raining), 'PRECIP NOW', '80%')

        quiet = forecast(now)
        set_chances(quiet, {}, default=29)
        self.assert_line(self.render(quiet), 'NO PRECIP')

    def test_precipitation_hour_label_is_local_across_dst_and_year_end(self):
        for now, likely, label in (
                ('2025-03-08T22:00:00', '2025-03-09T03:00:00', '3A'),  # spring forward
                ('2025-11-01T22:00:00', '2025-11-02T01:00:00-05:00', '1A'),  # repeated hour
                ('2025-12-31T22:00:00', '2026-01-01T00:00:00', '12A')):
            with self.subTest(now=now):
                value = forecast(instant(now))
                start = int(datetime.fromisoformat(likely).astimezone(EASTERN).timestamp()
                            if '-05:00' in likely else instant(likely))
                for period in value['weather']['periods']:
                    period['precipitation'] = 70 if period['startAt'] == start else 10
                self.assert_line(self.render(value), 'PRECIP ' + label, '70%')

    def test_unknown_or_missing_hours_never_fabricate_claims(self):
        now = instant('2025-01-15T07:30:00')

        # Known contiguous hours still support a "first likely hour" claim,
        # but a truncated horizon cannot support "no precipitation".
        truncated = forecast(now)
        set_chances(truncated, {10: 90})
        truncate(truncated, 4)  # 07:00 through 10:00
        self.assert_line(self.render(truncated), 'PRECIP 10A', '90%')
        dry_truncated = forecast(now)
        truncate(dry_truncated, 4)
        self.assert_line(self.render(dry_truncated), '')

        # An unknown chance before later precipitation blocks any claim.
        unknown = forecast(now)
        set_chances(unknown, {11: 90})
        unknown['weather']['periods'][1]['precipitation'] = None
        frame = self.render(unknown)
        self.assert_line(frame, '')
        self.assert_range(frame, 38, 16)

        # With the current hour missing nothing about "now" is known.
        late = forecast(now)
        del late['weather']['periods'][:2]
        frame = self.render(late)
        self.assertIn(1, frame[17 * WIDTH:22 * WIDTH])  # red NO WEATHER

    def test_contract_rejects_null_temperature_and_internal_hour_gaps(self):
        for change in ('null_temperature', 'gap'):
            value = forecast(instant('2025-01-15T07:30:00'))
            if change == 'gap':
                del value['weather']['periods'][1]
            else:
                value['weather']['periods'][1]['temperature'] = None
            controller = Controller()
            controller.step(0, response(value))
            self.assertFalse(controller.accepted)

    def test_48_periods_accepted_and_49_rejected(self):
        value = forecast(instant('2025-01-15T07:30:00'))
        self.render(value)
        last = value['weather']['periods'][-1]
        value['weather']['periods'].append(dict(last, startAt=last['endAt'], endAt=last['endAt'] + 3600))
        controller = Controller()
        controller.step(0, response(value))
        self.assertFalse(controller.accepted)
