"""Bounded, credential-free diagnostics; no CIRCUITPY filesystem writes.

NVM retains one sustained-failure observation and one latest checkpoint. The
records are checksummed, not power-loss atomic. Healthy checkpoints never
intentionally replace the incident. All storage errors disable writes for the
run without affecting the application.
"""

import struct

MAGIC = b"BCND\x01\x00\x00\x00"
FIELDS = ('run', 'uptime_s', 'accepted_age_s', 'failures', 'retry_ms',
          'free_bytes', 'elapsed_ms', 'stage', 'http', 'wifi', 'error', 'result')
STAGES = ('unknown', 'configuration', 'wifi', 'tls', 'pool', 'request',
          'headers', 'body', 'complete', 'contract', 'clock')
ERRORS = ('none', 'memory', 'os', 'value', 'runtime', 'other')
RESULTS = ('unknown', 'accepted', 'configuration', 'transport', 'framing',
           'http', 'contract', 'clock')
UNKNOWN = 0xFFFFFFFF
RECORD_BYTES = 52
STORAGE_BYTES = len(MAGIC) + RECORD_BYTES * 2
CHECKPOINT_SECONDS = 3600
WRITE_MIN_SECONDS = 300
RAM_RECORDS = 8
_live_journal = None


def _number(value):
    if type(value) is not int or value < 0:
        return UNKNOWN
    return min(value, UNKNOWN - 1)


def _code(value, choices):
    # Do not retain or print arbitrary strings from outcomes.
    return choices.index(value) if value in choices else 0


def _checksum(data):
    value = 2166136261
    for byte in data:
        value = ((value ^ byte) * 16777619) & UNKNOWN
    return value


def _encode(record):
    if record is None:
        return bytes(RECORD_BYTES)
    data = struct.pack('<12I', *record)
    return data + struct.pack('<I', _checksum(data))


def _decode(data):
    if data == bytes(RECORD_BYTES):
        return None
    if len(data) != RECORD_BYTES or _checksum(data[:48]) != struct.unpack('<I', data[48:])[0]:
        raise ValueError('Invalid diagnostic record')
    record = struct.unpack('<12I', data[:48])
    if (record[7] >= len(STAGES) or record[10] >= len(ERRORS)
            or record[11] >= len(RESULTS) or record[9] not in (0, 1, UNKNOWN)):
        raise ValueError('Invalid diagnostic codes')
    return record


def _print_record(label, record):
    if record is None:
        print('BEACON_HISTORY', label, 'none')
        return
    values = list(record)
    values[7] = STAGES[record[7]]
    values[10] = ERRORS[record[10]]
    values[11] = RESULTS[record[11]]
    parts = []
    for field, value in zip(FIELDS, values):
        parts.append(field)
        parts.append('unknown' if value == UNKNOWN else str(value))
    print('BEACON_HISTORY', label, ' '.join(parts))


class Journal:
    """Observe completed fetches; flush at a bounded main-loop cadence.

    Storage is a bytearray-like NVM adapter. Only a blank or recognized region
    may be written. The initial five-minute holdoff also applies after a reset.
    """

    def __init__(self, storage):
        self.status = 'unavailable'
        self._storage = storage
        self._incident = None
        self._checkpoint = None
        self._latest = None
        self._pending_incident = None
        self._incident_active = False
        self._urgent = False
        self._failures = 0
        self._last_write_s = 0
        self._next_checkpoint_s = CHECKPOINT_SECONDS
        self._run = 1
        self._recent = []
        try:
            if storage is None:
                return
            if len(storage) < STORAGE_BYTES:
                self.status = 'too_small'
                return
            data = bytes(storage[:STORAGE_BYTES])
            if data != bytes(STORAGE_BYTES):
                if data[:len(MAGIC)] != MAGIC:
                    self.status = 'foreign_or_version'
                    return
                corrupt = False
                # Decode independently: a damaged checkpoint must not hide a
                # still-readable incident. Never automatically repair corruption.
                for index in range(2):
                    start = len(MAGIC) + index * RECORD_BYTES
                    try:
                        record = _decode(data[start:start + RECORD_BYTES])
                    except ValueError:
                        corrupt = True
                        record = None
                    if index == 0:
                        self._incident = record
                    else:
                        self._checkpoint = record
                if corrupt:
                    self.status = 'corrupt'
                    return
            runs = [record[0] for record in (self._incident, self._checkpoint)
                    if record is not None]
            self._run = min(max(runs) + 1, UNKNOWN - 1) if runs else 1
            self.status = 'ready'
        except Exception:
            self.status = 'storage_error'

    def record(self, controller, outcome, elapsed_ms, free_bytes, connected=None):
        """Keep only numeric values and allowlisted codes, never wire data."""
        try:
            reason = controller.diagnostic_reason
            if controller.accepted:
                self._failures = 0
                if self._incident_active:
                    self._urgent = True
                    self._incident_active = False
            else:
                self._failures = min(self._failures + 1, UNKNOWN - 1)
            stage = outcome.get('stage', 'unknown')
            if reason in ('accepted', 'http'):
                stage = 'complete'
            elif reason in ('contract', 'clock'):
                stage = reason
            elif reason == 'configuration':
                stage = 'configuration'
            record = (
                self._run, _number(controller.uptime_seconds),
                _number(controller.accepted_age_seconds), self._failures,
                _number(controller.next_fetch_in_ms), _number(free_bytes),
                _number(elapsed_ms), _code(stage, STAGES),
                _number(outcome.get('status')),
                int(connected) if type(connected) is bool else UNKNOWN,
                _code(outcome.get('error', 'none'), ERRORS), _code(reason, RESULTS),
            )
            self._latest = record
            self._recent.append(record)
            if len(self._recent) > RAM_RECORDS:
                del self._recent[0]
            if self._failures >= 3:
                if not self._incident_active:
                    self._urgent = True
                    self._incident_active = True
                self._pending_incident = record
            self.tick(controller.uptime_seconds)
        except Exception:
            self.status = 'diagnostic_error'

    def tick(self, uptime_s):
        """Coalesce a pending incident/recovery, or save an hourly checkpoint."""
        if (self.status != 'ready' or self._latest is None
                or uptime_s - self._last_write_s < WRITE_MIN_SECONDS
                or (not self._urgent and uptime_s < self._next_checkpoint_s)):
            return
        try:
            incident = self._pending_incident or self._incident
            data = MAGIC + _encode(incident) + _encode(self._latest)
            # One NVM slice assignment; preserve bytes outside our region.
            self._storage[:STORAGE_BYTES] = data
            self._incident = incident
            self._checkpoint = self._latest
            self._pending_incident = None
            self._urgent = False
            self._last_write_s = uptime_s
            self._next_checkpoint_s = uptime_s + CHECKPOINT_SECONDS
        except Exception:
            # Retrying a failing NVM write every loop could wear flash or keep
            # the display stalled. Disable persistence until the next boot.
            self.status = 'storage_error'

    def report(self):
        """Print the latest safe fetch observation, including storage health."""
        print('BEACON_DIAGNOSTICS', 'version', 1, 'storage', self.status)
        _print_record('fetch', self._latest)

    def dump(self):
        """Print only the fixed safe diagnostic schema."""
        print('BEACON_DIAGNOSTICS', 'version', 1, 'storage', self.status)
        _print_record('incident', self._incident)
        _print_record('checkpoint', self._checkpoint)
        for record in self._recent:
            _print_record('ram', record)


def _board_storage():
    try:
        import microcontroller
        return microcontroller.nvm
    except Exception:
        return None


def open_journal():
    """Retain the RAM journal for callers inside this VM, not after code.py exits."""
    global _live_journal
    _live_journal = Journal(_board_storage())
    return _live_journal


def dump(saved_only=False):
    """Read this VM's live journal, if any; a fresh REPL reads saved evidence."""
    journal = _live_journal if not saved_only else None
    if journal is None:
        journal = Journal(_board_storage())
    journal.dump()
