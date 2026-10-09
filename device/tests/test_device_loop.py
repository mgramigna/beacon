"""Run the real board entry point with host adapters and finite loop time."""

import contextlib
import io
import runpy
import sys
import unittest
from pathlib import Path
from unittest.mock import MagicMock, Mock, patch

DEVICE_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(DEVICE_DIR))

import beacon_app  # noqa: E402
import beacon_diagnostics  # noqa: E402
from test_beacon_app import response, snapshot  # noqa: E402


class StopLoop(BaseException):
    pass


class DeviceLoopTest(unittest.TestCase):
    def run_loop(self, journal):
        controller = beacon_app.Controller()
        reference = snapshot()['clock']['referenceAt']
        outcomes = (
            response(snapshot(reference=reference)),
            {'failure': 'transport', 'stage': 'request', 'error': 'memory'},
            response(snapshot(reference=reference + 60)),
        )
        modules = {name: MagicMock() for name in (
            'gc', 'time', 'board', 'displayio', 'framebufferio', 'rgbmatrix',
            'wifi', 'adafruit_ticks',
        )}
        modules['adafruit_ticks'].ticks_ms.side_effect = (0, 0, 30000, 30000, 60000, 60000)
        modules['time'].monotonic.return_value = 0
        modules['time'].sleep.side_effect = (None, None, None, None, StopLoop())
        modules['gc'].mem_free.return_value = 1900000
        modules['wifi'].radio.connected = True
        transport = Mock()
        transport.fetch.side_effect = outcomes
        modules['beacon_network'] = transport
        with patch.dict(sys.modules, modules), patch.object(
                beacon_app, 'Controller', return_value=controller), patch.object(
                beacon_diagnostics, 'open_journal', return_value=journal), contextlib.redirect_stdout(io.StringIO()):
            with self.assertRaises(StopLoop):
                runpy.run_path(str(DEVICE_DIR / 'code.py'))
        self.assertEqual(transport.fetch.call_count, 3)
        self.assertTrue(controller.accepted)
        self.assertEqual(controller.next_fetch_in_ms, 30000)
        return controller

    def test_diagnostic_startup_failure_does_not_stop_fetches(self):
        journal = Mock()
        journal.dump.side_effect = MemoryError('private diagnostic text')
        self.run_loop(journal)
        journal.record.assert_not_called()

    def test_diagnostic_record_report_and_tick_failures_do_not_stop_recovery(self):
        for operation in ('record', 'report', 'tick'):
            with self.subTest(operation=operation):
                journal = Mock()
                getattr(journal, operation).side_effect = MemoryError('private diagnostic text')
                self.run_loop(journal)

    def test_real_journal_observations_do_not_change_loop_recovery(self):
        journal = beacon_diagnostics.Journal(bytearray(512))
        self.run_loop(journal)
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            journal.dump()
        text = output.getvalue()
        self.assertIn('stage request http unknown wifi 1 error memory result transport', text)
        self.assertEqual(text.count('BEACON_HISTORY ram '), 3)
        self.assertIn('uptime_s 60 accepted_age_s 0 failures 0', text)


if __name__ == '__main__':
    unittest.main()
