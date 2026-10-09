"""Persistent diagnostics exercised with the real controller, no board required."""

import contextlib
import io
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import beacon_diagnostics  # noqa: E402
from beacon_app import Controller  # noqa: E402
from beacon_diagnostics import (  # noqa: E402
    CHECKPOINT_SECONDS, FIELDS, MAGIC, RECORD_BYTES, STORAGE_BYTES,
    UNKNOWN, Journal, open_journal,
)
from test_beacon_app import response, snapshot  # noqa: E402


class Storage(bytearray):
    def __init__(self, size=512):
        super().__init__(size)
        self.writes = 0
        self.fail = False

    def __setitem__(self, key, value):
        self.writes += 1
        if self.fail:
            raise OSError('private error must not escape')
        super().__setitem__(key, value)


class DiagnosticsTest(unittest.TestCase):
    def setUp(self):
        self.storage = Storage()
        self.journal = Journal(self.storage)
        self.controller = Controller()
        self.controller.step(0)
        self.reference = snapshot()['clock']['referenceAt']

    def observe(self, seconds, outcome=None, connected=True, free_bytes=1900000):
        if outcome is None:
            outcome = response(snapshot(reference=self.reference + seconds))
        self.controller.step((seconds * 1000) % (1 << 29), outcome)
        self.journal.record(self.controller, outcome, 1234, free_bytes, connected)

    def failure(self, seconds, stage='request', error='os'):
        self.observe(seconds, {'failure': 'transport', 'stage': stage, 'error': error})

    def dump(self, journal=None):
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            (journal or self.journal).dump()
        return output.getvalue()

    def test_sustained_failure_survives_recovery_before_write_gate_and_restart(self):
        self.observe(0)
        for seconds in (30, 60, 90):
            self.failure(seconds)
        self.observe(100)
        self.assertEqual(self.storage.writes, 0)
        self.journal.tick(299)
        self.assertEqual(self.storage.writes, 0)
        self.journal.tick(300)
        self.assertEqual(self.storage.writes, 1)
        restored = Journal(self.storage)
        text = self.dump(restored)
        self.assertIn('incident run 1 uptime_s 90 accepted_age_s 90 failures 3', text)
        self.assertIn('stage request http unknown wifi 1 error os result transport', text)
        self.assertIn('checkpoint run 1 uptime_s 100 accepted_age_s 0 failures 0', text)
        self.assertIn('result accepted', text)

    def test_healthy_restart_never_evicts_incident(self):
        for seconds in (0, 60, 300):
            self.failure(seconds, stage='tls')
        original = bytes(self.storage[len(MAGIC):len(MAGIC) + RECORD_BYTES])
        self.journal = Journal(self.storage)
        self.controller = Controller()
        self.controller.step(0)
        writes = self.storage.writes
        for hour in range(1, 25):
            self.observe(hour * CHECKPOINT_SECONDS)
        self.assertEqual(self.storage.writes - writes, 24)
        self.assertEqual(bytes(self.storage[len(MAGIC):len(MAGIC) + RECORD_BYTES]), original)
        self.assertIn('incident run 1 uptime_s 300', self.dump(Journal(self.storage)))
        self.assertIn('checkpoint run 2', self.dump(Journal(self.storage)))

    def test_healthy_hourly_cadence_and_ram_history_are_bounded(self):
        self.observe(0)
        for seconds in range(30, 7201, 30):
            self.observe(seconds)
        self.assertEqual(self.storage.writes, 2)
        self.assertEqual(self.dump().count('BEACON_HISTORY ram '), 8)
        self.assertIn('BEACON_HISTORY incident none', self.dump(Journal(self.storage)))

    def test_failure_recovery_flapping_obeys_five_minute_gate(self):
        for seconds in range(0, 3601, 30):
            if (seconds // 30) % 4 == 3:
                self.observe(seconds)
            else:
                self.failure(seconds)
        self.assertEqual(self.storage.writes, 12)
        self.assertEqual(self.journal.status, 'ready')

    def test_sustained_failure_has_hourly_checkpoints_not_every_retry(self):
        for seconds in range(0, 7501, 30):
            self.failure(seconds)
        self.assertEqual(self.storage.writes, 3)  # 300, 3900, 7500
        self.assertIn('uptime_s 7500', self.dump(Journal(self.storage)))

    def test_multiple_pending_incidents_keep_latest_qualifying_failure(self):
        for seconds in (0, 30, 60):
            self.failure(seconds, stage='wifi')
        self.observe(90)
        for seconds in (120, 150, 180):
            self.failure(seconds, stage='body')
        self.observe(210)
        self.journal.tick(300)
        text = self.dump(Journal(self.storage))
        self.assertIn('incident run 1 uptime_s 180', text)
        self.assertIn('stage body', text)
        self.assertIn('checkpoint run 1 uptime_s 210', text)

    def test_reboot_holdoff_does_not_write_at_boot_or_immediate_failure(self):
        for _ in range(10):
            self.journal = Journal(self.storage)
            self.controller = Controller()
            self.controller.step(0)
            for seconds in (0, 30, 60):
                self.failure(seconds)
            self.journal.tick(299)
        self.assertEqual(self.storage.writes, 0)

    def test_storage_write_failure_is_safe_and_disables_further_writes(self):
        self.storage.fail = True
        for seconds in (0, 60, 300):
            self.failure(seconds)
        self.assertEqual(self.journal.status, 'storage_error')
        self.assertEqual(self.storage.writes, 1)
        self.observe(3600)
        self.journal.tick(7200)
        self.assertEqual(self.storage.writes, 1)
        self.assertTrue(self.controller.accepted)
        self.assertEqual(self.controller.next_fetch_in_ms, 30000)
        self.assertNotIn('private error', self.dump())

    def test_unavailable_small_foreign_and_unknown_version_storage_untouched(self):
        foreign = Storage()
        foreign[:8] = b'not ours'
        unsupported = Storage()
        unsupported[:8] = b'BCND\x02\x00\x00\x00'
        for storage, status in ((None, 'unavailable'), (Storage(32), 'too_small'),
                                (foreign, 'foreign_or_version'),
                                (unsupported, 'foreign_or_version')):
            before = bytes(storage) if storage is not None else None
            self.journal = Journal(storage)
            for seconds in (0, 60, 300):
                self.failure(seconds)
            self.assertEqual(self.journal.status, status)
            self.assertEqual(bytes(storage) if storage is not None else None, before)

    def test_corrupt_checkpoint_does_not_hide_intact_incident_or_auto_repair(self):
        for seconds in (0, 60, 300):
            self.failure(seconds)
        # Represent a torn/incorrect write, not merely a diagnostic exception.
        start = len(MAGIC) + RECORD_BYTES
        self.storage[start] ^= 1
        writes = self.storage.writes
        journal = Journal(self.storage)
        self.assertEqual(journal.status, 'corrupt')
        self.assertIn('incident run 1 uptime_s 300', self.dump(journal))
        self.assertIn('BEACON_HISTORY checkpoint none', self.dump(journal))
        journal.tick(7200)
        self.assertEqual(self.storage.writes, writes)

    def test_preserves_bytes_outside_region(self):
        self.storage[STORAGE_BYTES:] = b'x' * (len(self.storage) - STORAGE_BYTES)
        self.observe(3600)
        self.assertEqual(bytes(self.storage[STORAGE_BYTES:]), b'x' * (512 - STORAGE_BYTES))

    def test_untrusted_strings_and_payloads_never_enter_history(self):
        secret = 'secret-device-key-private-password'
        outcome = {'failure': 'transport', 'stage': secret, 'error': secret,
                   'status': secret, 'headers': {'Authorization': secret},
                   'body': secret, 'exception': secret}
        for seconds in (0, 60, 300):
            self.observe(seconds, outcome, connected=None, free_bytes=-1)
        self.assertNotIn(secret, self.dump())
        self.assertNotIn(secret.encode(), bytes(self.storage))
        self.assertIn('stage unknown http unknown wifi unknown error none result transport', self.dump())
        self.assertIn('free_bytes unknown', self.dump())
        self.assertIn('accepted_age_s unknown', self.dump())

    def test_controller_reports_contract_http_configuration_and_clock_separately(self):
        cases = (
            ({'status': 503, 'headers': {}}, 'http'),
            ({'status': 403, 'headers': {}}, 'configuration'),
            ({'failure': 'configuration'}, 'configuration'),
            ({'status': 200, 'headers': {}, 'body': b'{}'}, 'contract'),
            (response(snapshot(reference=self.reference - 1)), 'clock'),
        )
        self.observe(0)
        for index, (outcome, reason) in enumerate(cases):
            self.observe((index + 1) * 30, outcome)
            self.assertEqual(self.controller.diagnostic_reason, reason)
            self.assertFalse(self.controller.accepted)
            self.assertIn('result ' + reason, self.dump())

    def test_uptime_and_last_accept_age_cross_tick_wrap(self):
        self.controller = Controller()
        start = (1 << 29) - 1000
        self.controller.step(start, response(snapshot()))
        self.controller.step(1000, {'failure': 'transport'})
        self.assertEqual(self.controller.uptime_seconds, 2)
        self.assertEqual(self.controller.accepted_age_seconds, 2)
        self.journal.record(self.controller, {'failure': 'transport'}, 10, UNKNOWN * 2)
        self.assertIn('free_bytes ' + str(UNKNOWN - 1), self.dump())
        self.assertEqual(len(FIELDS), 12)

    def test_module_dump_exposes_live_ram_after_stopping_application(self):
        self.failure(60)
        output = io.StringIO()
        with patch.object(beacon_diagnostics, '_live_journal', self.journal), contextlib.redirect_stdout(output):
            beacon_diagnostics.dump()
        self.assertIn('BEACON_HISTORY ram run 1 uptime_s 60', output.getvalue())
        saved = io.StringIO()
        with patch.object(beacon_diagnostics, '_live_journal', self.journal), patch.object(
                beacon_diagnostics, '_board_storage', return_value=self.storage), contextlib.redirect_stdout(saved):
            beacon_diagnostics.dump(saved_only=True)
        self.assertNotIn('BEACON_HISTORY ram ', saved.getvalue())

    def test_missing_board_module_gracefully_disables_persistence(self):
        with patch.dict(sys.modules, {'microcontroller': None}):
            self.assertEqual(open_journal().status, 'unavailable')


if __name__ == '__main__':
    unittest.main()
