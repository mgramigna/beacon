"""Application-boundary tests runnable with stock host Python."""

import copy
import json
import hashlib
import sys
import unittest
from pathlib import Path

DEVICE_DIR = Path(__file__).resolve().parents[1]
FIXTURE_DIR = DEVICE_DIR.parent / 'packages' / 'api' / 'fixtures'
sys.path.insert(0, str(DEVICE_DIR))

from beacon_app import HEIGHT, WIDTH, Controller  # noqa: E402


class StartingFrameTest(unittest.TestCase):
    def test_complete_starting_frame(self):
        frame, action = Controller().step(123456)

        self.assertEqual(action, 'fetch')
        self.assertEqual(len(frame), WIDTH * HEIGHT)
        self.assertEqual(set(frame), {0, 1})
        self.assertEqual(
            hashlib.sha256(frame).hexdigest(),
            "1bece360d35b6ade85fa6a688b428af64afdc437e7c198612b675f03fec279bc",
        )

    def test_starting_frame_does_not_depend_on_time(self):
        first, _ = Controller().step(0)
        later, _ = Controller().step(0xFFFFFFFF)
        self.assertEqual(first, later)




def snapshot(reference=1736956800, count=3):
    departures = [dict(departureAt=reference + 63 + i * 600,
                       source=source, validatedAt=reference,
                       validUntil=reference + 86400, flags=[])
                  for i, source in enumerate(('predicted', 'estimated', 'scheduled'))][:count]
    bus_departures = [dict(item, departureAt=item['departureAt'] + 120)
                      for item in departures]
    periods = [dict(startAt=reference + 3600 - reference % 3600 + i * 3600,
                    endAt=reference + 7200 - reference % 3600 + i * 3600,
                    temperature=32 + i, precipitation=i * 10)
               for i in range(6)]
    return dict(version=1, clock=dict(referenceAt=reference, utcOffsetSeconds=-18000),
                services=dict(green_b_inbound=dict(state='available', reasons=[], departures=departures),
                              green_b_outbound=dict(state='empty', reasons=[], departures=[]),
                              **{'65_inbound': dict(state='available', reasons=[], departures=bus_departures)}),
                weather=dict(state='available', provider='nws',
                             units=dict(temperature='fahrenheit', precipitation='percent'),
                             checkedAt=reference, sourceUpdatedAt=reference,
                             expiresAt=periods[-1]['endAt'], periods=periods))


def with_current_hour(value):
    """Rebase the forecast to start at the hour containing referenceAt, as the
    API does; the default fixture starts at the following hour."""
    reference = value['clock']['referenceAt']
    start = reference - reference % 3600
    for index, period in enumerate(value['weather']['periods']):
        period.update(startAt=start + index * 3600, endAt=start + (index + 1) * 3600)
    value['weather']['expiresAt'] = min(value['weather']['expiresAt'],
                                        value['weather']['periods'][-1]['endAt'])
    return value


def label(frame):
    """Screen identity: header rows left of the wall clock, which ticks."""
    return bytes(frame[y * WIDTH + x] for y in range(8) for x in range(44))


def fixture(name):
    return json.loads((FIXTURE_DIR / name).read_text())


def response(value):
    body = json.dumps(value).encode()
    return dict(status=200, headers={'Content-Type': 'application/json; charset=utf-8',
                                     'Content-Length': str(len(body))}, body=body)


class ProductionTest(unittest.TestCase):
    def render(self, value):
        controller = Controller()
        self.assertEqual(controller.step(0)[1], 'fetch')
        self.assertIsNone(controller.accepted)
        frame, action = controller.step(2000, response(value))
        self.assertTrue(controller.accepted)
        self.assertIn(action, (None, 'fetch'))
        self.assertEqual(controller.step(2000), (frame, None))
        return hashlib.sha256(frame).hexdigest()

    def test_delayed_complete_outcome(self):
        controller = Controller()
        starting, action = controller.step(0)
        self.assertEqual(action, 'fetch')
        for now in (100, 2000, 60000):
            self.assertEqual(controller.step(now), (starting, None))
            self.assertIsNone(controller.accepted)
        frame, action = controller.step(60001, response(snapshot()))
        self.assertTrue(controller.accepted)
        self.assertIsNone(action)
        self.assertEqual(hashlib.sha256(frame).hexdigest(), GOLDENS[2])
        cycled, action = controller.step(120000)
        self.assertEqual(action, 'fetch')
        self.assertNotEqual(cycled, frame)

    def test_transient_backoff_steps_exact_deadlines_and_resets(self):
        controller = Controller()
        starting, _ = controller.step(0)
        receipt = 1000
        expected_delays = (30000, 61103, 122206, 240308, 300000, 300000)
        for expected in expected_delays:
            frame, action = controller.step(receipt, {'failure': 'timeout'})
            self.assertEqual((frame, action), (starting, None))
            self.assertFalse(controller.accepted)
            self.assertEqual(controller.next_fetch_in_ms, expected)
            self.assertIsNone(controller.step(receipt + expected - 1)[1])
            self.assertEqual(controller.next_fetch_in_ms, 1)
            receipt += expected
            self.assertEqual(controller.step(receipt)[1], 'fetch')
            self.assertIsNone(controller.next_fetch_in_ms)
            receipt += 1000

        controller.step(receipt, response(snapshot()))
        self.assertTrue(controller.accepted)
        self.assertEqual(controller.next_fetch_in_ms, 30000)
        controller.step(receipt + 30000)
        controller.step(receipt + 31000, {'failure': 'transport'})
        self.assertEqual(controller.next_fetch_in_ms, 30000)

    def test_rate_limit_deadlines_and_never_shortens_backoff(self):
        controller = Controller()
        controller.step(0)
        controller.step(1000, {'status': 429, 'headers': {'Retry-After': '900'}})
        self.assertEqual(controller.next_fetch_in_ms, 900000)
        controller.step(901000)
        controller.step(902000, {'status': 429, 'headers': {'Retry-After': '1'}})
        self.assertEqual(controller.next_fetch_in_ms, 900000)

        for value in (None, '', '-1', '1.5', 'Wed, 21 Oct 2015 07:28:00 GMT'):
            fresh = Controller()
            fresh.step(0)
            headers = {} if value is None else {'Retry-After': value}
            fresh.step(1000, {'status': 429, 'headers': headers})
            self.assertEqual(fresh.next_fetch_in_ms, 60000)

    def test_configuration_frame_slow_retry_and_recovery(self):
        for outcome in ({'failure': 'configuration'}, {'status': 401, 'headers': {}},
                        {'status': 403, 'headers': {}}):
            controller = Controller()
            starting, _ = controller.step(0)
            configuration, action = controller.step(1000, outcome)
            self.assertIsNone(action)
            self.assertNotEqual(configuration, starting)
            self.assertEqual(hashlib.sha256(configuration).hexdigest(),
                             CONFIGURATION_GOLDEN)
            self.assertEqual(controller.next_fetch_in_ms, 600000)
            same_configuration, action = controller.step(2000)
            self.assertIs(same_configuration, configuration)
            self.assertIsNone(action)
            self.assertIsNone(controller.step(600999)[1])
            self.assertEqual(controller.step(601000)[1], 'fetch')
            restored, _ = controller.step(602000, response(snapshot()))
            self.assertTrue(controller.accepted)
            self.assertEqual(hashlib.sha256(restored).hexdigest(), GOLDENS[2])
            self.assertEqual(controller.next_fetch_in_ms, 30000)

    def test_three_screen_cycle_and_tick_wrap(self):
        controller = Controller()
        accepted_at = (1 << 29) - 4000
        green, _ = controller.step(accepted_at, response(snapshot()))
        self.assertEqual(hashlib.sha256(green).hexdigest(), GOLDENS[2])

        before_cycle, _ = controller.step((accepted_at + 7699) % (1 << 29))
        bus, _ = controller.step((accepted_at + 8000) % (1 << 29))
        weather, _ = controller.step((accepted_at + 16000) % (1 << 29))
        green_again, _ = controller.step((accepted_at + 28000) % (1 << 29))
        self.assertEqual(label(before_cycle), label(green))
        self.assertNotEqual(label(bus), label(green))
        self.assertNotEqual(label(weather), label(bus))
        self.assertEqual(label(green_again), label(green))

    def test_countdown_row_removal_and_immediate_refresh(self):
        countdown = Controller()
        one_minute, _ = countdown.step(0, response(snapshot(count=1)))
        zero_minutes, _ = countdown.step(1000)
        self.assertNotEqual(zero_minutes, one_minute)

        value = snapshot(count=1)
        value['services']['green_b_inbound']['departures'][0]['departureAt'] = value['clock']['referenceAt'] + 10
        controller = Controller()
        final_minute, _ = controller.step(1000, response(value))
        empty_rows, action = controller.step(8000)
        self.assertEqual(action, 'fetch')
        self.assertNotEqual(empty_rows, final_minute)
        self.assertEqual(label(empty_rows), label(final_minute))

    def test_failures_age_retained_content_to_old_data_and_offline_then_recover(self):
        value = snapshot(count=1)
        reference = value['clock']['referenceAt']
        value['services']['green_b_inbound']['departures'][0].update(
            validUntil=reference + 10, departureAt=reference + 300)
        controller = Controller()
        fresh, _ = controller.step(0, response(value))
        controller.step(24000)  # regular poll, Green-B cycle
        old, action = controller.step(25000, {'status': 500, 'headers': {}})
        self.assertIsNone(action)
        self.assertNotEqual(old, fresh)
        self.assertEqual(hashlib.sha256(old).hexdigest(), RETAINED_OLD_DATA_GOLDEN)
        self.assertEqual(controller.next_fetch_in_ms, 30000)
        self.assertEqual(controller.step(55000)[1], 'fetch')
        offline, _ = controller.step(144000, {'failure': 'timeout'})
        self.assertEqual(hashlib.sha256(offline).hexdigest(), OFFLINE_GOLDEN)
        self.assertEqual(controller.next_fetch_in_ms, 61103)
        recovered_value = snapshot(reference=reference + 145)
        restored, _ = controller.step(145000, response(recovered_value))
        self.assertTrue(controller.accepted)
        expected, _ = Controller().step(0, response(recovered_value))
        self.assertEqual(restored, expected)

    def test_failure_classes_preserve_complete_frame_and_schedule_retry(self):
        malformed = response(snapshot())
        malformed['body'] = b'{'
        malformed['headers']['Content-Length'] = '1'
        encoded = response(snapshot())
        encoded['headers']['Content-Encoding'] = 'gzip'
        rejected_clock = response(snapshot(reference=1736956799))
        outcomes = ({'failure': 'transport'}, {'failure': 'timeout'},
                    {'failure': 'framing'}, {'status': 503, 'headers': {}},
                    malformed, encoded, rejected_clock)
        for outcome in outcomes:
            controller = Controller()
            accepted, _ = controller.step(0, response(snapshot()))
            controller.step(30000)
            retained, action = controller.step(31000, outcome)
            self.assertIsNone(action)
            self.assertEqual(len(retained), WIDTH * HEIGHT)
            self.assertNotEqual(retained, accepted)  # countdown aged during request
            self.assertEqual(controller.next_fetch_in_ms, 30000)

    def test_regular_poll_and_blocking_return_recheck(self):
        controller = Controller()
        controller.step(0, response(snapshot()))
        self.assertIsNone(controller.step(29999)[1])
        self.assertEqual(controller.step(30000)[1], 'fetch')

        # The old snapshot continues aging while the synchronous request blocks.
        rejected = response(snapshot(reference=1736956799))
        frame, action = controller.step(64000, rejected)
        self.assertFalse(controller.accepted)
        self.assertIsNone(action)
        comparison = Controller()
        comparison.step(0, response(snapshot()))
        expected, _ = comparison.step(64000)
        self.assertEqual(frame, expected)

    def test_accepted_poll_preserves_service_cycle(self):
        controller = Controller()
        green, _ = controller.step(0, response(snapshot()))
        green_at_poll, action = controller.step(30000)
        self.assertEqual(action, 'fetch')
        self.assertEqual(label(green_at_poll), label(green))
        refreshed, _ = controller.step(31000, response(snapshot(reference=1736956831)))
        self.assertTrue(controller.accepted)
        self.assertEqual(label(refreshed), label(green_at_poll))

    def test_clock_anomalies_do_not_replace_or_reanchor(self):
        for reference in (1736956799, 1736956875):
            controller = Controller()
            controller.step(0, response(snapshot()))
            controller.step(10000)
            frame, _ = controller.step(11000, response(snapshot(reference=reference)))
            self.assertFalse(controller.accepted)
            comparison = Controller()
            comparison.step(0, response(snapshot()))
            expected, _ = comparison.step(11000)
            self.assertEqual(frame, expected)

    def test_long_tick_wrap_preserves_elapsed_time(self):
        value = snapshot()
        for key in ('green_b_inbound', '65_inbound'):
            value['services'][key] = dict(state='empty', reasons=[], departures=[])
        wrapped = Controller()
        wrapped.step(0, response(value))
        day = 86400000
        frame = None
        for instant in (day, 2 * day, 3 * day, 4 * day, 5 * day,
                        6 * day, (7 * day) % (1 << 29)):
            frame, _ = wrapped.step(instant % (1 << 29))
        equivalent = Controller()
        expected, _ = equivalent.step((7 * day) % (1 << 29), response(value))
        # Seven days is an exact number of 28-second display rotations.
        self.assertEqual(label(frame), label(expected))

    def test_mixed_empty_and_unavailable_outcomes_are_service_local(self):
        value = snapshot()
        value['services']['green_b_inbound'] = dict(
            state='empty', reasons=[], departures=[])
        value['services']['65_inbound'] = dict(
            state='unavailable', reasons=['lookup_failed'], departures=[])
        controller = Controller()
        empty, _ = controller.step(0, response(value))
        unavailable, _ = controller.step(8000)
        self.assertNotEqual(empty, unavailable)
        self.assertEqual(hashlib.sha256(empty).hexdigest(), GOLDENS[3])
        self.assertNotEqual(hashlib.sha256(unavailable).hexdigest(), GOLDENS[3])

    def test_old_data_is_service_local_and_starts_at_exact_validity_boundary(self):
        value = snapshot(count=2)
        for item in value['services']['green_b_inbound']['departures']:
            item['validUntil'] = value['clock']['referenceAt'] + 10
        controller = Controller()
        normal, _ = controller.step(0, response(value))
        just_before, _ = controller.step(6999)
        old, _ = controller.step(7000)
        bus, _ = controller.step(8000)
        self.assertNotIn(5, just_before[24 * WIDTH:32 * WIDTH])
        self.assertNotEqual(old, normal)
        self.assertIn(5, old[24 * WIDTH:32 * WIDTH])
        self.assertEqual(hashlib.sha256(old).hexdigest(), OLD_DATA_GOLDEN)
        self.assertNotIn(5, bus[24 * WIDTH:32 * WIDTH])

    def test_old_data_drops_rows_and_refresh_resets_aging(self):
        value = snapshot(count=2)
        reference = value['clock']['referenceAt']
        first, second = value['services']['green_b_inbound']['departures']
        first.update(validUntil=reference + 10, departureAt=reference + 15)
        second.update(validUntil=reference + 20, departureAt=reference + 100)
        controller = Controller()
        controller.step(0, response(value))
        old, _ = controller.step(7000)
        after_departure, _ = controller.step(24000)
        self.assertNotEqual(after_departure, old)

        for state in ('available', 'empty', 'unavailable'):
            stale = Controller()
            stale.step(0, response(value))
            stale.step(7000)
            fresh = snapshot(reference=reference + 7, count=2)
            if state != 'available':
                fresh['services']['green_b_inbound'] = dict(
                    state=state, reasons=[], departures=[])
            restored, _ = stale.step(7000, response(fresh))
            expected, _ = Controller().step(7000, response(fresh))
            self.assertTrue(stale.accepted)
            self.assertEqual(restored, expected)

    def test_old_data_grace_expires_on_next_service_frame(self):
        value = snapshot(count=1)
        reference = value['clock']['referenceAt']
        value['services']['green_b_inbound']['departures'][0].update(
            validUntil=reference + 9, departureAt=reference + 300)
        controller = Controller()
        controller.step(0, response(value))
        controller.step(139999)
        offline, _ = controller.step(140000)
        self.assertEqual(set(offline), {0, 1})
        self.assertEqual(hashlib.sha256(offline).hexdigest(), OFFLINE_GOLDEN)
        self.assertNotEqual(offline, Controller().step(0)[0])

    def test_departure_removed_at_acceptance_does_not_age_other_rows(self):
        value = snapshot(count=2)
        reference = value['clock']['referenceAt']
        value['services']['green_b_inbound']['departures'][0].update(
            validUntil=reference + 2, departureAt=reference + 3)
        controller = Controller()
        frame, _ = controller.step(0, response(value))
        self.assertNotIn(5, frame[24 * WIDTH:32 * WIDTH])

    def test_bus_golden_frames(self):
        cases = [snapshot(count=count) for count in (1, 2, 3)]
        for instant in (1741503540, 1741503600, 1762063140, 1762063200):
            # Bus fixtures are two minutes later than Green-B fixtures.
            cases.append(snapshot(reference=instant - 183, count=1))
        actual = []
        for value in cases:
            controller = Controller()
            controller.step(0, response(value))
            frame, _ = controller.step(8000)
            actual.append(hashlib.sha256(frame).hexdigest())
        self.assertEqual(actual, BUS_GOLDENS)

    def test_api_weather_fixtures_render_complete_golden_frames(self):
        names = ('available', 'extreme', 'partial', 'stale',
                 'time-boundary', 'unavailable')
        expected = (
            'd679f90d55ec0ad82067b1ea20e471a7976854648998665f7dc8a5168af69843',
            'db44fe6e2147d95c87b163a9b2a0bf5b80c9a273453fb7bb406188158e16c931',
            'dbd3b090b0664d29f703da84278912c0dca2c051c70f9bd716d6d66442364850',
            '011855c1b39fa3d2b4f0b395e18fe425908fc7e8d8444504ed4b9b065e1760f7',
            '06b4c277fb311acffd6c328aba47ed59cfc0df327bd987170ffaee2d3d5e947a',
            '31b75c3e73b93b61a82622f688a907c1241ed1d5d052b889d463a57d1e7c6d97',
        )
        actual = []
        for name in names:
            controller = Controller()
            controller.step(0, response(fixture('snapshot-weather-%s.json' % name)))
            frame, _ = controller.step(16000)
            self.assertTrue(controller.accepted)
            self.assertEqual(len(frame), WIDTH * HEIGHT)
            actual.append(hashlib.sha256(frame).hexdigest())
        self.assertEqual(tuple(actual), expected)

    def test_retained_weather_becomes_stale_at_exact_one_hour_boundary(self):
        reference = 1736956800
        before = with_current_hour(snapshot(reference=reference))
        before['weather']['checkedAt'] = reference - 3580
        before['weather']['sourceUpdatedAt'] = before['weather']['checkedAt']
        boundary = copy.deepcopy(before)
        boundary['weather']['checkedAt'] -= 1
        boundary['weather']['sourceUpdatedAt'] -= 1
        frames = []
        for value in (before, boundary):
            controller = Controller()
            controller.step(0, response(value))
            frame, _ = controller.step(16000)
            frames.append(frame)
        self.assertNotEqual(frames[0], frames[1])
        self.assertEqual(frames[1][:WIDTH], bytes([5]) * WIDTH)

    def test_current_hour_remains_eligible_until_its_end(self):
        boundary = 1736960400
        value = snapshot(reference=boundary - 19)
        value['weather']['periods'] = value['weather']['periods'][:1]
        value['weather']['expiresAt'] = value['weather']['periods'][0]['endAt']
        controller = Controller()
        controller.step(0, response(value))
        eligible, _ = controller.step(16000)
        still_eligible, _ = controller.step(17000)
        self.assertEqual(eligible, still_eligible)
        self.assertNotIn(1, eligible)
        exhausted, _ = controller.step(3628000)
        self.assertIn(1, exhausted[17 * WIDTH:22 * WIDTH])

    def test_weather_selection_advances_without_repeating_or_padding(self):
        value = fixture('snapshot-weather-partial.json')
        controller = Controller()
        controller.step(0, response(value))
        initial, _ = controller.step(16000)
        # Advance to the next UTC-hour boundary while returning to weather screen.
        elapsed = 3600 * 1000 + 16000
        advanced, _ = controller.step(elapsed % (1 << 29))
        self.assertNotEqual(advanced, initial)
        self.assertEqual(len(advanced), WIDTH * HEIGHT)

    def test_successful_refresh_preserves_weather_screen(self):
        value = snapshot()
        controller = Controller()
        controller.step(0, response(value))
        weather, _ = controller.step(16000)
        refreshed = snapshot(reference=value['clock']['referenceAt'] + 17)
        after_refresh, _ = controller.step(17000, response(refreshed))
        self.assertTrue(controller.accepted)
        # A successful refresh updates data without restarting the rotation.
        self.assertEqual(after_refresh, weather)

    def test_weather_expires_to_no_weather_without_aging_transit(self):
        value = with_current_hour(snapshot())
        value['weather']['expiresAt'] = value['clock']['referenceAt'] + 20
        controller = Controller()
        transit, _ = controller.step(0, response(value))
        weather, _ = controller.step(16000)
        self.assertNotIn(1, weather)
        expired, _ = controller.step(44000)
        self.assertIn(1, expired[17 * WIDTH:22 * WIDTH])
        # The next Green-B screen still has its original transit header.
        green, _ = controller.step(56000)
        self.assertEqual(label(green), label(transit))

    def test_exact_screen_boundaries_and_large_step_cycle_catch_up(self):
        value = snapshot()
        controller = Controller()
        green, _ = controller.step(0, response(value))
        # Each screen's final TRANSITION_MS is the slide into the next one.
        before_bus, _ = controller.step(7699)
        bus, _ = controller.step(8000)
        before_weather, _ = controller.step(15699)
        weather, _ = controller.step(16000)
        still_weather, _ = controller.step(27400)
        before_green, _ = controller.step(27699)
        green_again, _ = controller.step(28000)
        self.assertEqual(label(before_bus), label(green))
        self.assertEqual(label(before_weather), label(bus))
        self.assertEqual(still_weather, weather)
        self.assertEqual(label(before_green), label(weather))
        self.assertEqual(label(green_again), label(green))

        # A synchronous request can block across several whole cycles. The
        # first frame after return reflects the resulting cycle position.
        blocked = Controller()
        blocked.step(0, response(value))
        blocked.step(30000)  # request begins two seconds into Green-B
        caught_up, _ = blocked.step(47000, {'failure': 'timeout'})
        comparison = Controller()
        comparison.step(0, response(value))
        expected, _ = comparison.step(47000)
        self.assertEqual(caught_up, expected)

    def test_buffer_exhausts_at_period_end_without_waiting_for_request(self):
        boundary = 1736960400
        value = snapshot(reference=boundary - 19)
        controller = Controller()
        controller.step(0, response(value))
        frames = []
        for hours in range(8):
            hour = hours * 3600000
            instant = hour + ((16000 - hour) % 28000)
            frame, _ = controller.step(instant % (1 << 29))
            frames.append(frame)
        self.assertEqual(len({bytes(frame) for frame in frames[:4]}), 4)
        self.assertNotIn(1, frames[4])
        # The header clock advances hourly; the forecast body does not.
        self.assertEqual(frames[5][7 * WIDTH:], frames[6][7 * WIDTH:])
        self.assertNotEqual(frames[6], frames[7])
        self.assertIn(1, frames[7][17 * WIDTH:22 * WIDTH])

    def test_blocking_request_catches_up_minute_date_and_weather_period(self):
        # 2025-01-01 04:59:40 UTC is Dec 31, 11:59 PM Eastern. A failed
        # request returns after local midnight and the next forecast boundary.
        reference = 1735707575
        value = snapshot(reference=reference)
        first_period = 1735707600
        value['weather']['periods'] = [
            dict(startAt=first_period + i * 3600,
                 endAt=first_period + (i + 1) * 3600,
                 temperature=10 + i, precipitation=20 + i)
            for i in range(6)
        ]
        value['weather']['expiresAt'] = value['weather']['periods'][-1]['endAt']
        blocked = Controller()
        blocked.step(0, response(value))
        blocked.step(30000)  # poll starts on Green-B
        caught_up, _ = blocked.step(64000, {'failure': 'timeout'})

        comparison = Controller()
        comparison.step(0, response(value))
        expected, _ = comparison.step(64000)
        self.assertEqual(caught_up, expected)
        self.assertEqual(hashlib.sha256(caught_up).hexdigest(),
                         'b3d7e386b0cef971b8563f95b4ab316780b9b640c724765b9edb322cf760b9ac')
        self.assertEqual(blocked.next_fetch_in_ms, 30000)

    def test_cold_boot_and_failed_recovery_never_fabricate_time(self):
        controller = Controller()
        starting, action = controller.step(0)
        self.assertEqual(action, 'fetch')
        after_timeout, action = controller.step(120000, {'failure': 'timeout'})
        self.assertEqual(after_timeout, starting)
        self.assertIsNone(action)
        self.assertFalse(controller.accepted)
        self.assertEqual(controller.step(150000)[1], 'fetch')
        synchronized, _ = controller.step(151000, response(snapshot()))
        self.assertTrue(controller.accepted)
        self.assertNotEqual(synchronized, starting)
        recovered_weather, _ = controller.step(167000)
        fresh = Controller()
        fresh.step(0, response(snapshot()))
        expected_weather, _ = fresh.step(16000)
        self.assertEqual(recovered_weather, expected_weather)

    def test_accepted_weather_only_failure_does_not_renew_transit(self):
        value = snapshot(count=1)
        reference = value['clock']['referenceAt']
        value['services']['green_b_inbound']['departures'][0].update(
            departureAt=reference + 300, validUntil=reference + 20)
        controller = Controller()
        original, _ = controller.step(0, response(value))

        weather_failed = copy.deepcopy(value)
        weather_failed['clock']['referenceAt'] = reference + 10
        weather_failed['weather'].update(
            state='unavailable', checkedAt=reference + 10,
            expiresAt=reference + 10, periods=[])
        weather_failed['weather'].pop('sourceUpdatedAt')
        accepted, _ = controller.step(7000, response(weather_failed))
        self.assertTrue(controller.accepted)
        self.assertEqual(label(accepted), label(original))

        # The original transit validUntil still controls aging even though a
        # newer snapshot successfully supplied a weather-only failure state.
        no_weather, _ = controller.step(16000)
        self.assertIn(1, no_weather[17 * WIDTH:22 * WIDTH])
        old, _ = controller.step(28000)
        self.assertIn(5, old[24 * WIDTH:32 * WIDTH])

    def test_weather_failure_ages_independently_from_transit(self):
        value = snapshot(count=1)
        reference = value['clock']['referenceAt']
        value['services']['green_b_inbound']['departures'][0].update(
            departureAt=reference + 5000, validUntil=reference + 4900)
        value['weather']['checkedAt'] = reference - 3580
        value['weather']['sourceUpdatedAt'] = value['weather']['checkedAt']
        value['weather']['expiresAt'] = reference + 3610
        controller = Controller()
        controller.step(0, response(value))
        controller.step(30000)
        controller.step(31000, {'failure': 'timeout'})
        controller.step(40000)
        green, _ = controller.step(48000)
        self.assertNotIn(5, green[24 * WIDTH:32 * WIDTH])

        expired_weather, _ = controller.step(3656000)
        self.assertIn(1, expired_weather[17 * WIDTH:22 * WIDTH])
        still_transit, _ = controller.step(3664000)
        self.assertNotIn(5, still_transit[24 * WIDTH:32 * WIDTH])

    def test_outbound_is_valid_but_never_displayed(self):
        value = snapshot()
        value['services']['green_b_outbound'] = copy.deepcopy(
            value['services']['green_b_inbound'])
        controller = Controller()
        green, _ = controller.step(0, response(value))
        bus, _ = controller.step(8000)
        self.assertTrue(controller.accepted)
        self.assertEqual(hashlib.sha256(green).hexdigest(), GOLDENS[2])
        self.assertNotEqual(label(bus), label(green))

    def test_row_geometry(self):
        frame, _ = Controller().step(0, response(snapshot()))
        # Hero band (7-row bar, white 5x7 text), then two dim 3x5 rows.
        for y, height, color, text_color in ((8, 7, 4, 3), (18, 5, 4, 7), (26, 5, 5, 7)):
            band = range(y * WIDTH, min(y + 8, HEIGHT) * WIDTH)
            expected_bar = {dy * WIDTH + x
                            for dy in range(y, y + height) for x in (0, 1)}
            self.assertEqual({i for i in band if frame[i] == color}, expected_bar)
            self.assertIn(text_color, {frame[i] for i in band})
            for dy in range(y, y + height):
                self.assertEqual(frame[dy * WIDTH + 2], 0)
                self.assertEqual(frame[dy * WIDTH + 26:dy * WIDTH + 40],
                                 bytes(14))
            self.assertTrue(any(frame[dy * WIDTH + x]
                                for dy in range(y, y + height) for x in range(3, 10)))
            # Absolute times are right-aligned to the panel edge.
            self.assertTrue(any(frame[dy * WIDTH + 63]
                                for dy in range(y, y + height)))
            self.assertEqual(frame[(y + height) * WIDTH:min(y + 8, HEIGHT) * WIDTH],
                             bytes((min(y + 8, HEIGHT) - y - height) * WIDTH))
        self.assertNotIn(3, frame[18 * WIDTH:])
        self.assertEqual(len(frame), WIDTH * HEIGHT)

    def test_screen_change_slides_next_screen_up_with_ease_out(self):
        value = snapshot()
        for key in ('green_b_inbound', '65_inbound'):
            for departure in value['services'][key]['departures']:
                departure['departureAt'] += 600  # keep countdowns steady
        controller = Controller()
        controller.step(0, response(value))
        # All samples share the colon-off half second and the same minute.
        green, _ = controller.step(7600)
        steps = [controller.step(instant)[0] for instant in (7700, 7800, 7900)]
        bus, _ = controller.step(8600)
        self.assertNotEqual(label(green), label(bus))
        for frame, offset in zip(steps, (12, 22, 28)):
            split = offset * WIDTH
            self.assertEqual(frame[:-split], green[split:])
            self.assertEqual(frame[-split:], bus[:split])

    def test_header_colon_and_due_departure_blink_on_anchored_half_seconds(self):
        value = snapshot()
        for departure in value['services']['green_b_inbound']['departures']:
            departure['departureAt'] += 630  # clear of any minute boundary
        controller = Controller()
        on, _ = controller.step(0, response(value))
        self.assertEqual(controller.step(499)[0], on)
        off, _ = controller.step(500)
        # 11:00 is right-aligned; only its colon (x=54, rows 2 and 4) blinks.
        self.assertEqual({i for i in range(WIDTH * HEIGHT) if on[i] != off[i]},
                         {2 * WIDTH + 54, 4 * WIDTH + 54})
        self.assertEqual(controller.step(1000)[0], on)

        due = Controller()
        bright, _ = due.step(0, response(snapshot()))
        due.step(1000)  # the first departure is now under a minute away
        now_on, _ = due.step(1400)
        now_off, _ = due.step(1500)
        hero = [y * WIDTH + x for y in range(8, 15) for x in range(3, 20)]
        self.assertEqual({now_on[i] for i in hero} - {0}, {3})
        self.assertEqual({now_off[i] for i in hero} - {0}, {7})
        self.assertNotEqual(bright[8 * WIDTH:15 * WIDTH], now_on[8 * WIDTH:15 * WIDTH])

    def test_golden_frames(self):
        cases = []
        for count in (1, 2, 3):
            cases.append(snapshot(count=count))
        for state in ('empty', 'unavailable'):
            value = snapshot()
            value['services']['green_b_inbound'].update(state=state, departures=[])
            cases.append(value)
        value = snapshot(count=1)
        value['services']['green_b_inbound']['departures'][0]['departureAt'] -= 1
        cases.append(value)  # margin yields 0 MIN
        value = copy.deepcopy(value)
        value['services']['green_b_inbound']['departures'][0]['departureAt'] -= 59
        cases.append(value)  # exactly passed at reference + 3
        # Just before/at both DST transitions, each using departure's offset.
        for instant in (1741503540, 1741503600, 1762063140, 1762063200):
            value = snapshot(reference=instant - 63, count=1)
            cases.append(value)
        expected = GOLDENS
        self.assertEqual([self.render(value) for value in cases], expected)

    def assert_rejected(self, outcome):
        controller = Controller()
        starting, _ = controller.step(0)
        frame, action = controller.step(2000, outcome)
        self.assertFalse(controller.accepted)
        self.assertEqual(frame, starting)
        self.assertIsNone(action)
        good, _ = controller.step(3000, response(snapshot()))
        expected = Controller()
        expected.step(3000, response(snapshot()))
        aged, _ = expected.step(4000)
        frame, _ = controller.step(4000, outcome)
        self.assertFalse(controller.accepted)
        self.assertNotEqual(good, aged)
        self.assertEqual(frame, aged)

    def test_http_failures(self):
        self.assert_rejected({'failure': 'timeout'})
        for status in (True, 201, 301, 429, 500):
            value = response(snapshot())
            value['status'] = status
            self.assert_rejected(value)
        for key, values in {
            'Content-Type': (None, 'text/html', 'application/json; charset=latin-1'),
            'Content-Length': (None, '0', '-1', '+1', '1.0', '8193', '1,1', '1'),
            'Content-Encoding': ('identity', 'gzip', ''),
            'Transfer-Encoding': ('chunked', ''),
        }.items():
            for invalid in values:
                value = response(snapshot())
                if invalid is None:
                    value['headers'].pop(key)
                else:
                    value['headers'][key] = invalid
                self.assert_rejected(value)
        for body in (b'{', b'null', b'\xff', b'[]', b'x' * 8193):
            value = response(snapshot())
            value['body'] = body
            value['headers']['Content-Length'] = str(len(body))
            self.assert_rejected(value)
        value = response(snapshot())
        value['headers']['content-length'] = value['headers']['Content-Length']
        self.assert_rejected(value)

    def test_contract_all_services(self):
        for key in ('green_b_inbound', 'green_b_outbound', '65_inbound'):
            base = snapshot()
            base['services'][key] = copy.deepcopy(base['services']['green_b_inbound'])
            for field, invalid in (
                ('state', 'unknown'), ('state', 'empty'), ('reasons', ['bogus']),
                ('reasons', ['stale', 'stale']), ('departures', []),
                ('departures', base['services'][key]['departures'] * 2),
                ('extra', 1),
            ):
                value = copy.deepcopy(base)
                value['services'][key][field] = invalid
                self.assert_rejected(response(value))
            for field, invalid in (
                ('departureAt', True), ('departureAt', 1.5), ('departureAt', 8640000000001),
                ('departureAt', base['clock']['referenceAt'] - 1),
                ('departureAt', base['clock']['referenceAt'] + 5401),
                ('source', 'live'), ('validatedAt', None), ('validUntil', 0),
                ('flags', ['bogus']), ('flags', ['stale', 'stale']), ('extra', 1),
            ):
                value = copy.deepcopy(base)
                value['services'][key]['departures'][0][field] = invalid
                self.assert_rejected(response(value))
            for field in ('state', 'reasons', 'departures'):
                value = copy.deepcopy(base)
                del value['services'][key][field]
                self.assert_rejected(response(value))
            for field in ('departureAt', 'source', 'validatedAt', 'validUntil', 'flags'):
                value = copy.deepcopy(base)
                del value['services'][key]['departures'][0][field]
                self.assert_rejected(response(value))
        for field, invalid in (('version', True), ('version', 2), ('extra', 1),
                               ('clock', {}), ('services', {})):
            value = snapshot()
            value[field] = invalid
            self.assert_rejected(response(value))

    def test_strict_weather_contract(self):
        base = snapshot()
        invalid_weather = (
            ('state', 'fresh'), ('provider', 'other'), ('checkedAt', True),
            ('expiresAt', base['clock']['referenceAt']), ('extra', 1),
        )
        for field, invalid in invalid_weather:
            value = copy.deepcopy(base)
            value['weather'][field] = invalid
            self.assert_rejected(response(value))
        for field in ('state', 'provider', 'units', 'checkedAt', 'expiresAt', 'periods'):
            value = copy.deepcopy(base)
            del value['weather'][field]
            self.assert_rejected(response(value))
        for field, invalid in (
                ('startAt', 1), ('endAt', 1), ('temperature', -201),
                ('temperature', 201), ('precipitation', -1),
                ('precipitation', 101), ('extra', 1)):
            value = copy.deepcopy(base)
            value['weather']['periods'][0][field] = invalid
            self.assert_rejected(response(value))
        value = copy.deepcopy(base)
        value['weather']['periods'][1]['startAt'] += 3600
        value['weather']['periods'][1]['endAt'] += 3600
        self.assert_rejected(response(value))
        mutations = []
        value = copy.deepcopy(base)
        value['weather']['checkedAt'] = base['clock']['referenceAt'] + 1
        mutations.append(value)
        value = copy.deepcopy(base)
        value['weather']['sourceUpdatedAt'] = value['weather']['checkedAt'] + 1
        mutations.append(value)
        value = copy.deepcopy(base)
        value['weather']['units']['extra'] = 'x'
        mutations.append(value)
        value = copy.deepcopy(base)
        value['weather']['periods'].append(copy.deepcopy(value['weather']['periods'][-1]))
        mutations.append(value)
        value = copy.deepcopy(base)
        value['weather'].update(state='unavailable', periods=[])
        value['weather']['periods'] = base['weather']['periods'][:1]
        mutations.append(value)
        value = copy.deepcopy(base)
        value['weather'].update(state='available', periods=[])
        mutations.append(value)
        for value in mutations:
            self.assert_rejected(response(value))

    def test_clock_and_root_shapes(self):
        for field, invalid in (('referenceAt', True), ('referenceAt', 1.5),
                               ('referenceAt', 8640000000001),
                               ('utcOffsetSeconds', -86401), ('utcOffsetSeconds', False),
                               ('extra', 0)):
            value = snapshot()
            value['clock'][field] = invalid
            self.assert_rejected(response(value))
        for field in ('version', 'clock', 'services', 'weather'):
            value = snapshot()
            del value[field]
            self.assert_rejected(response(value))
        for key in ('green_b_inbound', 'green_b_outbound', '65_inbound'):
            value = snapshot()
            del value['services'][key]
            self.assert_rejected(response(value))
            value = snapshot()
            value['services'][key] = copy.deepcopy(value['services']['green_b_inbound'])
            value['services'][key]['departures'].reverse()
            self.assert_rejected(response(value))

    def test_exact_maximum_and_case_insensitive_headers(self):
        value = response(snapshot())
        value['body'] += b' ' * (8192 - len(value['body']))
        value['headers'] = {'CONTENT-LENGTH': '8192', 'content-type': 'application/json'}
        controller = Controller()
        controller.step(0, value)
        self.assertTrue(controller.accepted)


OLD_DATA_GOLDEN = 'a3150ec03142b17a360b4715ab136425e60407a39dde3d43c34a377d26ebd4be'
RETAINED_OLD_DATA_GOLDEN = '068220f322c9dfc2bb8ee1f2f92fa656f4c973f55445dea7c3672ab7562905bd'
OFFLINE_GOLDEN = '471e0424d3738c38a4be2a59f788912a262b324ce4d0906765aad62316e7d714'
CONFIGURATION_GOLDEN = '97a65fe7eac97b70a8a0eb95858d7f5bcf9b1b8ca538ff6c039738c213165cac'

BUS_GOLDENS = [
    '758e483c648e15440c03c18c519ccd7674c93e9fccd97eec7afd0a24c77cc1fd',
    '1ad8f0b15a54ff58958dcba730f98b552bd4e575cfdef041a8e5dafed26f9f41',
    'f779620f5366750579c33b86dcd0d3037928d5505f602ac032b81b9666a368e6',
    '751e8475b5ad64d2ab1fc8e0b60673e698ce4a0ab3410d6c615879ca59d58066',
    '297eceb92cd345e89ee70ffcf15e17c5827de60b606f950bc7a155f3393d1ac4',
    '751e8475b5ad64d2ab1fc8e0b60673e698ce4a0ab3410d6c615879ca59d58066',
    '18605aee130ba28ebc404ad29c76becb756dd78d1831160711ca2016ba9b7dba',
]

GOLDENS = [
    'd92dd74d2cb1a6a46399f427f23bbcc2b3eabec0b60d0500d8a9c56db72322ba',
    '5acb304c660b90b442b972d086881ae998ee9102a3ed23a1e0cf102c4faaaca6',
    '31bbc3fbd69f86eb29c11bae91348708d6741651d529e06a4cd259b79aba1d3b',
    '55a413c089b271e348478455d8d2ac93958fe89b7a1004f37a34dcb6625b4835',
    'fb39537b02facb1d2fc28a8f5ebdbede60b857807892085f155e18c7d59abd2f',
    '2a0bad741dcda726c585b5b17c1973b7a5a9d239acd9cb6d679f7dc5ef141dde',
    'e40e336106fcc32ea6ea3829b191bb86169337807b1a9c8c89642dbe161f77aa',
    'd97d0aa05adc99c8d0561a8bb248a1bd0843b11ebc989ec7b429ab78054a38ce',
    '9b41b941c88faf7ef3b631d8371f2c764cdaa7bf1f017cab79833a95d789a522',
    'd97d0aa05adc99c8d0561a8bb248a1bd0843b11ebc989ec7b429ab78054a38ce',
    '261b72f342f64a56e5886522faa7b07e65d5c925920c2f60f5e1c30d7a157d9f',
]


if __name__ == "__main__":
    unittest.main()
