"""Application-boundary tests runnable with stock host Python."""

import copy
import json
import hashlib
import sys
import unittest
from pathlib import Path

DEVICE_DIR = Path(__file__).resolve().parents[1]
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
    return dict(version=1, clock=dict(referenceAt=reference, utcOffsetSeconds=-18000),
                services=dict(green_b_inbound=dict(state='available', reasons=[], departures=departures),
                              green_b_outbound=dict(state='empty', reasons=[], departures=[]),
                              **{'65_inbound': dict(state='unavailable', reasons=['lookup_failed'], departures=[])}))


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
        self.assertIsNone(action)
        self.assertEqual(controller.step(99999), (frame, None))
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
        self.assertEqual(controller.step(120000), (frame, None))

    def test_failed_complete_outcome_does_not_retry(self):
        controller = Controller()
        starting, _ = controller.step(0)
        self.assertEqual(controller.step(60000, {'failure': 'timeout'}),
                         (starting, None))
        self.assertFalse(controller.accepted)
        self.assertEqual(controller.step(120000), (starting, None))
        self.assertFalse(controller.accepted)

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
        frame, _ = controller.step(4000, outcome)
        self.assertFalse(controller.accepted)
        self.assertEqual(frame, good)

    def test_http_failures(self):
        self.assert_rejected({'failure': 'timeout'})
        for status in (True, 201, 301, 401, 403, 429, 500):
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

    def test_clock_and_root_shapes(self):
        for field, invalid in (('referenceAt', True), ('referenceAt', 1.5),
                               ('referenceAt', 8640000000001),
                               ('utcOffsetSeconds', -86401), ('utcOffsetSeconds', False),
                               ('extra', 0)):
            value = snapshot()
            value['clock'][field] = invalid
            self.assert_rejected(response(value))
        for field in ('version', 'clock', 'services'):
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


GOLDENS = ['00b22429bce2c0939b88da884470369c84fcd477893d3e31874912318b8c2cb1', '57d0cb526f2a720ce08879c9353bbf75a11eb8a57b2abfdd935847f930a0388a', 'be4c6cfd10ab9356c6a57fba058ee326593ffb5cb2922817eb4ede49e17583a6', 'c85338f0706d68d2ae22b096d85c1c01a9043558b3f4f1d23197d2df81960733', '46307ad214ecde2835d946375d8b27a2dd10ddb519e3d11e1fe8733ba30f6618', '598c2e50bca28deefaab980c0742a87fdefe5d5dc301fba9c80fb83c9927aff7', 'ca1fd53db49332f179d7d9f4ccccf7326ffc0e46f628ef8b0cb423edbdc6094b', '71d5dc1c49c3d94c99387b12f78cb06402a943e93af8fc6e813ab19932b2b00f', '1a871d56abedf91c0963bfb05e943a1e61ca057e91b47e80821c380f28d9d401', '71d5dc1c49c3d94c99387b12f78cb06402a943e93af8fc6e813ab19932b2b00f', 'b3ec4068ed5992b75cc40078cf8673a6fc37b52a5dc7121f524b741c150615a4']


if __name__ == "__main__":
    unittest.main()
