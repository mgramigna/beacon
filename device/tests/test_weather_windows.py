"""Window semantics asserted through Controller's rendered text, not selectors."""

import copy
from datetime import datetime, timedelta
import unittest
from zoneinfo import ZoneInfo

from test_beacon_app import Controller, WIDTH, response, snapshot
from beacon_app import SMALL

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


class WeatherWindowTest(unittest.TestCase):
    def render(self, value):
        controller = Controller()
        controller.step(0, response(value))
        self.assertTrue(controller.accepted)
        return controller.step(16000)[0]

    def assert_text(self, frame, column, y, text):
        # Reuse only the font alphabet; build an independent occupancy mask.
        width = 20 if column == 2 else 21
        expected = [[False] * width for _ in range(5)]
        left = (width - (len(text) * 4 - 1)) // 2
        for index, character in enumerate(text):
            for row, bits in enumerate(SMALL[character]):
                for bit in range(3):
                    expected[row][left + index * 4 + bit] = bool(bits & (4 >> bit))
        actual = [[bool(frame[(y + row) * WIDTH + column * 22 + x])
                   for x in range(width)] for row in range(5)]
        self.assertEqual(actual, expected, (column, y, text))

    def assert_columns(self, frame, labels, temperatures):
        for column, (label, temperature) in enumerate(zip(labels, temperatures)):
            self.assert_text(frame, column, 7, label)
            self.assert_text(frame, column, 16, '%dF' % temperature)
            self.assert_text(frame, column, 26, '10%')

    def test_exact_window_transitions_advance_retained_frame(self):
        cases = (
            ('10:00:00', ('AM', 'MID', 'PM'), (24, 27, 31), ('MID', 'PM', 'EVE'), (27, 31, 35)),
            ('14:00:00', ('MID', 'PM', 'EVE'), (28, 31, 35), ('PM', 'EVE', 'AM'), (31, 35, 24)),
            ('19:00:00', ('PM', 'EVE', 'AM'), (33, 35, 24), ('AM', 'MID', 'PM'), (24, 28, 32)),
        )
        for clock, before_labels, before_temps, after_labels, after_temps in cases:
            with self.subTest(clock=clock):
                now = instant('2025-01-15T' + clock)
                value = forecast(now - 1)
                controller = Controller()
                controller.step(0, response(value))
                self.assertTrue(controller.accepted)
                self.assert_columns(controller.step(16000)[0], before_labels, before_temps)
                self.assert_columns(controller.step(17000)[0], after_labels, after_temps)

    def test_tomorrow_rollover_across_dst_and_year_end(self):
        for date in ('2025-03-08', '2025-11-01', '2025-12-31'):
            for clock in ('19:00:00', '23:59:59'):
                with self.subTest(date=date, clock=clock):
                    now = instant(date + 'T' + clock)
                    tomorrow = datetime.fromtimestamp(now, EASTERN).date() + timedelta(days=1)
                    self.assert_columns(self.render(forecast(now)), ('AM', 'MID', 'PM'),
                                        tuple(tomorrow.day + hour for hour in (8, 12, 16)))
        # The local day changes, but the same forecast windows remain on screen.
        for date in ('2025-03-09', '2025-11-02', '2026-01-01'):
            now = instant(date + 'T00:00:00')
            day = datetime.fromtimestamp(now, EASTERN).day
            self.assert_columns(self.render(forecast(now)), ('AM', 'MID', 'PM'),
                                tuple(day + hour for hour in (8, 12, 16)))

    def test_representative_temperature_uses_next_remaining_hour(self):
        for clock, expected in (('07:30:00', 23), ('08:30:00', 23), ('09:00:00', 24),
                                ('12:59:59', 27), ('13:00:00', 28), ('17:00:00', 32)):
            with self.subTest(clock=clock):
                frame = self.render(forecast(instant('2025-01-15T' + clock)))
                self.assert_text(frame, 0, 16, '%dF' % expected)

    def test_rain_is_peak_over_remaining_window_not_representative_hour(self):
        now = instant('2025-01-15T07:30:00')
        value = forecast(now)
        for period in value['weather']['periods']:
            hour = datetime.fromtimestamp(period['startAt'], EASTERN).hour
            period['precipitation'] = {7: 80, 8: 20, 9: 60, 10: 100}.get(hour, 10)
        frame = self.render(value)
        self.assert_text(frame, 0, 16, '23F')
        self.assert_text(frame, 0, 26, '80%')
        later = copy.deepcopy(value)
        fresh = snapshot(reference=instant('2025-01-15T08:00:00') - 19)
        later['clock'] = fresh['clock']
        later['services'] = fresh['services']
        self.assert_text(self.render(later), 0, 26, '60%')

    def test_missing_hours_and_null_values_do_not_fabricate_values(self):
        now = instant('2025-01-15T07:30:00')
        for change, temperature, rain in (
                ('missing_target', '24F', '-'),
                ('missing_early', '23F', '-'), ('null_rain', '23F', '-'),
                ('missing_window', '-', '-')):
            with self.subTest(change=change):
                value = forecast(now)
                periods = value['weather']['periods']
                hour = lambda p: datetime.fromtimestamp(p['startAt'], EASTERN).hour
                if change == 'missing_target':
                    periods[:] = periods[2:]
                elif change == 'missing_early':
                    periods[:] = periods[1:]
                elif change == 'missing_window':
                    periods[:] = periods[3:]
                else:
                    for period in periods:
                        if hour(period) == 8:
                            period['precipitation'] = None
                frame = self.render(value)
                self.assert_text(frame, 0, 7, 'AM')
                self.assert_text(frame, 0, 16, temperature)
                self.assert_text(frame, 0, 26, rain)
                self.assert_text(frame, 1, 16, '27F')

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
