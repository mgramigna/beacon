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

        before_cycle, _ = controller.step((accepted_at + 7999) % (1 << 29))
        bus, _ = controller.step((accepted_at + 8000) % (1 << 29))
        weather, _ = controller.step((accepted_at + 16000) % (1 << 29))
        green_again, _ = controller.step((accepted_at + 28000) % (1 << 29))
        self.assertEqual(before_cycle[:8 * WIDTH], green[:8 * WIDTH])
        self.assertNotEqual(bus[:8 * WIDTH], green[:8 * WIDTH])
        self.assertNotEqual(weather[:8 * WIDTH], bus[:8 * WIDTH])
        self.assertEqual(green_again[:8 * WIDTH], green[:8 * WIDTH])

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
        self.assertEqual(empty_rows[:8 * WIDTH], final_minute[:8 * WIDTH])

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
        self.assertEqual(green_at_poll[:8 * WIDTH], green[:8 * WIDTH])
        refreshed, _ = controller.step(31000, response(snapshot(reference=1736956831)))
        self.assertTrue(controller.accepted)
        self.assertEqual(refreshed[:8 * WIDTH], green_at_poll[:8 * WIDTH])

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
        self.assertEqual(frame[:8 * WIDTH], expected[:8 * WIDTH])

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
        self.assertIn(5, after_departure[24 * WIDTH:32 * WIDTH])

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

    def test_old_data_grace_expires_at_exact_boundary(self):
        value = snapshot(count=1)
        reference = value['clock']['referenceAt']
        value['services']['green_b_inbound']['departures'][0].update(
            validUntil=reference + 9, departureAt=reference + 300)
        controller = Controller()
        controller.step(0, response(value))
        just_before, _ = controller.step(125999)
        offline, _ = controller.step(126000)
        self.assertIn(5, just_before[24 * WIDTH:32 * WIDTH])
        self.assertNotEqual(just_before, offline)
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
            '792a20810855bc20f04d6951970e55f3ad0684e445b059d7f25b5f3162cfdce5',
            '76eeebbd521e182c4f81eb1cd7cfc5f866a11b5277beda108bb900e3dc042573',
            'a19398f61c580ab84be6c67e042132aa2679c65bfa1453b9df59905ae1bcd6f9',
            '3e7ee6cd3f7d2ffcb5bd9a77d73ae20ecda533bd3a1d483c20cc6404b703564b',
            '744fcc576be55aae944ec7e5f0139122dfe593795d72d761cfc3fd3703337def',
            'da28c8262a1d7c639192fa4ce8f7e1ed7ac005173ca7d9f2744df075cac60e68',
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
        before = snapshot(reference=reference)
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
        self.assertIn(5, frames[1][7 * WIDTH:12 * WIDTH])

    def test_equal_start_is_eligible_then_exhaustion_shows_no_weather(self):
        boundary = 1736960400
        value = snapshot(reference=boundary - 19)
        value['weather']['periods'] = value['weather']['periods'][:1]
        value['weather']['expiresAt'] = value['weather']['periods'][0]['endAt']
        controller = Controller()
        controller.step(0, response(value))
        eligible, _ = controller.step(16000)
        exhausted, _ = controller.step(17000)
        self.assertNotEqual(eligible, exhausted)
        self.assertNotIn(1, eligible[7 * WIDTH:12 * WIDTH])
        self.assertIn(1, exhausted[7 * WIDTH:12 * WIDTH])

    def test_weather_selection_advances_without_repeating_or_padding(self):
        value = fixture('snapshot-weather-partial.json')
        controller = Controller()
        controller.step(0, response(value))
        initial, _ = controller.step(16000)
        # Advance to the next UTC-hour boundary while returning to weather screen.
        elapsed = 3600 * 1000 + 16000
        advanced, _ = controller.step(elapsed % (1 << 29))
        self.assertNotEqual(advanced, initial)
        # The remaining single period leaves the unused columns black.
        self.assertEqual(advanced[14 * WIDTH + 22:32 * WIDTH:WIDTH], bytes(18))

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
        value = snapshot()
        value['weather']['expiresAt'] = value['clock']['referenceAt'] + 20
        controller = Controller()
        transit, _ = controller.step(0, response(value))
        no_weather, _ = controller.step(16000)
        self.assertNotEqual(no_weather, transit)
        expired, _ = controller.step(44000)
        self.assertNotEqual(expired, no_weather)
        # The next Green-B screen still has its original transit header.
        green, _ = controller.step(56000)
        self.assertEqual(green[:8 * WIDTH], transit[:8 * WIDTH])

    def test_exact_screen_boundaries_and_large_step_cycle_catch_up(self):
        value = snapshot()
        controller = Controller()
        green, _ = controller.step(0, response(value))
        before_bus, _ = controller.step(7999)
        bus, _ = controller.step(8000)
        before_weather, _ = controller.step(15999)
        weather, _ = controller.step(16000)
        still_weather, _ = controller.step(23999)
        before_green, _ = controller.step(27999)
        green_again, _ = controller.step(28000)
        self.assertEqual(before_bus[:8 * WIDTH], green[:8 * WIDTH])
        self.assertEqual(before_weather[:8 * WIDTH], bus[:8 * WIDTH])
        self.assertEqual(still_weather, weather)
        self.assertEqual(before_green[:7 * WIDTH], weather[:7 * WIDTH])
        self.assertEqual(green_again[:8 * WIDTH], green[:8 * WIDTH])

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

    def test_six_period_buffer_advances_without_waiting_for_request(self):
        boundary = 1736960400
        value = snapshot(reference=boundary - 19)
        controller = Controller()
        controller.step(0, response(value))
        frames = []
        for hours in range(7):
            hour = hours * 3600000
            instant = hour + ((16000 - hour) % 28000)
            frame, _ = controller.step(instant % (1 << 29))
            frames.append(frame)
        self.assertEqual(len({bytes(frame) for frame in frames[:6]}), 6)
        self.assertIn(1, frames[6][7 * WIDTH:12 * WIDTH])
        self.assertNotIn(1, frames[5][7 * WIDTH:12 * WIDTH])

    def test_local_midnight_year_rollover_and_dst_period_labels(self):
        def weather_at(now, starts):
            value = snapshot(reference=now - 19)
            value['weather']['periods'] = [
                dict(startAt=start, endAt=start + 3600,
                     temperature=10 + index, precipitation=20 + index)
                for index, start in enumerate(starts)
            ]
            value['weather']['expiresAt'] = starts[-1] + 3600
            controller = Controller()
            controller.step(0, response(value))
            return controller.step(16000)[0]

        # Exact date-band pixels prove the Eastern calendar crosses the year.
        before = weather_at(1735707599, [1735707600 + i * 3600 for i in range(6)])
        after = weather_at(1735707600, [1735707600 + i * 3600 for i in range(6)])
        self.assertEqual(
            [hashlib.sha256(frame[:5 * WIDTH]).hexdigest() for frame in (before, after)],
            ['00c110a702bf2daca94a16839044311c99111eb27d280f729e542daea4bfdae0',
             '1de5b73decf5ce680a593167646250751b380b127e9ce88cc900ed7d08aabc42'])

        # Exact label pixels prove spring skips 2 AM. Fall has two distinct UTC
        # periods both honestly labelled 1 AM; their values remain distinct.
        spring = weather_at(1741503600, [1741503600 + i * 3600 for i in range(6)])
        fall = weather_at(1762059600, [1762059600 + i * 3600 for i in range(6)])

        def column(frame, left, top, bottom, width=21):
            return b''.join(bytes(frame[y * WIDTH + left:y * WIDTH + left + width])
                            for y in range(top, bottom))

        spring_labels = column(spring, 0, 14, 19) + column(spring, 22, 14, 19)
        self.assertEqual(hashlib.sha256(spring_labels).hexdigest(),
                         'e488c77b0c95c2d51a91c5e6c300cb22ea1e0e660c86576b4e493b155c0dab41')
        self.assertEqual(column(fall, 0, 14, 19),
                         column(fall, 22, 14, 19))
        self.assertNotEqual(column(fall, 0, 20, 25),
                            column(fall, 22, 20, 25))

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
                         'd37a8d4cd7e21c699edc25e7e43efe673466ddd7a1521a96b1ba3c1a8cb73952')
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
        self.assertEqual(accepted[:8 * WIDTH], original[:8 * WIDTH])

        # The original transit validUntil still controls aging even though a
        # newer snapshot successfully supplied a weather-only failure state.
        no_weather, _ = controller.step(16000)
        self.assertIn(1, no_weather[7 * WIDTH:12 * WIDTH])
        old, _ = controller.step(24000)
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
        transit, _ = controller.step(0, response(value))
        controller.step(30000)
        controller.step(31000, {'failure': 'timeout'})
        stale_weather, _ = controller.step(40000)
        self.assertIn(5, stale_weather[7 * WIDTH:12 * WIDTH])
        green, _ = controller.step(48000)
        self.assertEqual(green[:8 * WIDTH], transit[:8 * WIDTH])
        self.assertNotIn(5, green[24 * WIDTH:32 * WIDTH])

        expired_weather, _ = controller.step(3640000)
        self.assertIn(1, expired_weather[7 * WIDTH:12 * WIDTH])
        still_transit, _ = controller.step(3648000)
        self.assertEqual(still_transit[:8 * WIDTH], transit[:8 * WIDTH])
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
        self.assertNotEqual(bus[:8 * WIDTH], green[:8 * WIDTH])

    def test_row_geometry(self):
        frame, _ = Controller().step(0, response(snapshot()))
        for row, color in enumerate((4, 4, 5)):
            y = 8 + row * 8
            expected_bar = {dy * WIDTH + x
                            for dy in range(y, y + 5) for x in (0, 1)}
            actual_bar = {i for i in range(y * WIDTH, (y + 8) * WIDTH)
                          if frame[i] == color}
            self.assertEqual(actual_bar, expected_bar)
            for dy in range(y, y + 5):
                self.assertEqual(frame[dy * WIDTH + 2], 0)
                self.assertEqual(frame[dy * WIDTH + 26:dy * WIDTH + 40],
                                 bytes(14))
            self.assertTrue(any(frame[dy * WIDTH + 3]
                                for dy in range(y, y + 5)))
            self.assertTrue(any(frame[dy * WIDTH + 40]
                                for dy in range(y, y + 5)))
            self.assertEqual(frame[(y + 5) * WIDTH:(y + 8) * WIDTH],
                             bytes(3 * WIDTH))
        self.assertEqual(len(frame), WIDTH * HEIGHT)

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
            'Content-Length': (None, '0', '-1', '+1', '1.0', '4097', '1,1', '1'),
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
        for body in (b'{', b'null', b'\xff', b'[]', b'x' * 4097):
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
        value['body'] += b' ' * (4096 - len(value['body']))
        value['headers'] = {'CONTENT-LENGTH': '4096', 'content-type': 'application/json'}
        controller = Controller()
        controller.step(0, value)
        self.assertTrue(controller.accepted)


OLD_DATA_GOLDEN = 'a33df362859e040cf20e7adaf78c8002eae97b6f367b023099af1ee2f8811ff3'
RETAINED_OLD_DATA_GOLDEN = '50e9f370d90fc0acde3f10820577e8f51ae59ab2139098faf0f56bc44b3b6e4f'
OFFLINE_GOLDEN = '471e0424d3738c38a4be2a59f788912a262b324ce4d0906765aad62316e7d714'
CONFIGURATION_GOLDEN = '97a65fe7eac97b70a8a0eb95858d7f5bcf9b1b8ca538ff6c039738c213165cac'

BUS_GOLDENS = [
    'df97e00d494eb21f2d52d4dfbf29de7c2993da328a2b96842106c6b0841be5f4',
    '5638904c0e80fa6db0df4763d053b69571be2bdeb76f3602f9269c586eff2863',
    '548b53c5c57285b2f901b4a91e76478208dac9a7d4b569ebe8d0dea05d7eda82',
    'cd5888d57fb6a5c1add0d923f5eea21b2d0be7fc60e9f0aeece417d03b9ff076',
    'aaa9dec37653a81cfc32884137a01360870694c8f17d2b5ab0621ab5d5b498a0',
    'cd5888d57fb6a5c1add0d923f5eea21b2d0be7fc60e9f0aeece417d03b9ff076',
    '6092d1ded2b98f5b0046ac668735ea6484e5edf486f800ac72fa09120848053e',
]

GOLDENS = ['00b22429bce2c0939b88da884470369c84fcd477893d3e31874912318b8c2cb1', '57d0cb526f2a720ce08879c9353bbf75a11eb8a57b2abfdd935847f930a0388a', 'be4c6cfd10ab9356c6a57fba058ee326593ffb5cb2922817eb4ede49e17583a6', 'c85338f0706d68d2ae22b096d85c1c01a9043558b3f4f1d23197d2df81960733', '46307ad214ecde2835d946375d8b27a2dd10ddb519e3d11e1fe8733ba30f6618', '598c2e50bca28deefaab980c0742a87fdefe5d5dc301fba9c80fb83c9927aff7', 'ca1fd53db49332f179d7d9f4ccccf7326ffc0e46f628ef8b0cb423edbdc6094b', '71d5dc1c49c3d94c99387b12f78cb06402a943e93af8fc6e813ab19932b2b00f', '1a871d56abedf91c0963bfb05e943a1e61ca057e91b47e80821c380f28d9d401', '71d5dc1c49c3d94c99387b12f78cb06402a943e93af8fc6e813ab19932b2b00f', 'b3ec4068ed5992b75cc40078cf8673a6fc37b52a5dc7121f524b741c150615a4']


if __name__ == "__main__":
    unittest.main()
