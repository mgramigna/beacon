"""Offline registry regression using unmodified ConnectionManager 3.1.8."""

import hashlib
import importlib.util
import sys
import types
import unittest
from pathlib import Path
from unittest.mock import Mock, mock_open, patch

DEVICE_DIR = Path(__file__).resolve().parents[1]
FIXTURE = Path(__file__).parent / 'fixtures/connection_manager_3_1_8/adafruit_connection_manager.py'


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class Radio:
    connected = True


class Pool:
    def __init__(self, radio):
        self.radio = radio


class RegistryRetentionTest(unittest.TestCase):
    def setUp(self):
        typing_socket = types.ModuleType('circuitpython_typing.socket')
        for name in ('CircuitPythonSocketType', 'InterfaceType', 'SocketpoolModuleType',
                     'SocketType', 'SSLContextType'):
            setattr(typing_socket, name, object)
        self.modules = {
            'circuitpython_typing': types.ModuleType('circuitpython_typing'),
            'circuitpython_typing.socket': typing_socket,
            'wifi': types.SimpleNamespace(radio=Radio()),
            'socketpool': types.SimpleNamespace(SocketPool=Mock(side_effect=Pool)),
            'ssl': types.SimpleNamespace(create_default_context=Mock(side_effect=Mock)),
        }
        self.enterContext(patch.dict(sys.modules, self.modules))
        self.enterContext(patch.object(sys, 'path', [str(DEVICE_DIR)] + sys.path))
        self.manager = load('adafruit_connection_manager', FIXTURE)
        self.enterContext(patch.dict(sys.modules, {'adafruit_connection_manager': self.manager}))
        self.mode = 'success'
        self.pools = []
        self.contexts = []
        self.managers = []
        self.sockets = []
        self.response = Mock(status_code=200, headers={
            'Content-Type': 'application/json', 'Content-Length': '2'})
        self.response.iter_content.side_effect = lambda **kw: iter((b'{}',))

        def session(pool, context):
            self.pools.append(pool)
            self.contexts.append(context)
            if self.mode == 'before':
                raise OSError('Session failed before registration')
            # Requests' pinned Session.__init__ calls this real public getter.
            manager = self.manager.get_connection_manager(pool)
            self.managers.append(manager)
            if self.mode in ('free_failure', 'socket_failure'):
                key = ('example.test', 443, 'https:', None)
                if key not in manager._managed_socket_by_key:
                    socket = Mock()
                    manager._register_connected_socket(key, socket)
                    manager.free_socket(socket)
                socket = manager.get_socket('example.test', 443, 'https:')
                self.sockets.append(socket)
                manager.free_socket(socket)
                if self.mode == 'free_failure':
                    manager._free_sockets = Mock(side_effect=MemoryError('free failed'))
                else:
                    socket.close.side_effect = OSError('close failed')
            if self.mode == 'after':
                raise OSError('Session failed after registration')
            return types.SimpleNamespace(get=request)

        def request(*args, **kwargs):
            if self.mode == 'request':
                raise OSError('request failed')
            return self.response

        self.enterContext(patch.dict(sys.modules, {
            'adafruit_requests': types.SimpleNamespace(Session=session),
        }))
        self.network = load('network_retention_under_test', DEVICE_DIR / 'beacon_network.py')
        settings = {'CIRCUITPY_WIFI_SSID': 'test-network',
                    'CIRCUITPY_WIFI_PASSWORD': 'test-password',
                    'BEACON_PRODUCTION_DEVICE_KEY': 'ab' * 32,
                    'BEACON_PRODUCTION_URL': 'https://beacon-api.example.test/v1/snapshot'}
        self.enterContext(patch.object(self.network.os, 'getenv', side_effect=settings.get))
        self.enterContext(patch('builtins.open', mock_open(read_data='test trust anchor')))

    def registries(self):
        return tuple(getattr(self.manager, name) for name in (
            '_global_connection_managers', '_global_key_by_socketpool',
            '_global_socketpools', '_global_ssl_contexts'))

    def assert_released(self):
        self.assertEqual(tuple(len(registry) for registry in self.registries()), (0, 0, 0, 0))

    def test_fixture_is_unmodified(self):
        self.assertEqual(hashlib.sha256(FIXTURE.read_bytes()).hexdigest(),
                         '65e2426c2d9ad44a1428c6ce547f4dfbd1f0b02f3a1a75b0274bb4c975f1c18b')

    def test_repeated_successes_and_errors_release_all_registries(self):
        for mode in ('success', 'request', 'before', 'after') * 5:
            self.mode = mode
            outcome = self.network.fetch()
            self.assertEqual('body' in outcome, mode == 'success')
            self.assert_released()
        self.assertEqual(len(set(self.pools)), 20)
        for context in self.contexts:
            context.load_verify_locations.assert_called_once_with(cadata='test trust anchor')
        self.response.close.assert_called()

    def test_failed_socket_disposal_cannot_reuse_available_socket(self):
        for mode in ('free_failure', 'socket_failure'):
            with self.subTest(mode=mode):
                self.mode = mode
                self.assertIn('body', self.network.fetch())
                old_pool, old_manager, old_socket = (
                    self.pools[-1], self.managers[-1], self.sockets[-1])
                self.assertIn(old_socket, old_manager._available_sockets)
                self.assert_released()
                self.assertIn('body', self.network.fetch())
                self.assertIsNot(self.pools[-1], old_pool)
                self.assertIsNot(self.managers[-1], old_manager)
                self.assertIsNot(self.sockets[-1], old_socket)
                self.assert_released()

    def test_radio_helper_registries_are_untouched(self):
        helpers = self.registries()[1:]
        for registry in helpers:
            registry['unrelated'] = object()
        snapshots = tuple(dict(registry) for registry in helpers)
        for mode in ('success', 'request', 'before', 'after',
                     'free_failure', 'socket_failure'):
            self.mode = mode
            self.network.fetch()
            self.assertEqual(tuple(dict(registry) for registry in helpers), snapshots)
            self.assertEqual(self.manager._global_connection_managers, {})
        with patch.object(self.manager, 'ConnectionManager', side_effect=MemoryError):
            self.network.fetch()
        self.assertEqual(tuple(dict(registry) for registry in helpers), snapshots)
        self.assertEqual(self.manager._global_connection_managers, {})

    def test_response_close_failure_still_disposes_manager(self):
        self.response.close.side_effect = OSError('response close failed')
        self.assertIn('body', self.network.fetch())
        self.assert_released()

    def test_transient_manager_constructor_failure_does_not_retry_in_cleanup(self):
        original = self.manager.ConnectionManager
        attempts = []

        def construct(pool):
            attempts.append(pool)
            if len(attempts) == 1:
                raise MemoryError('transient')
            return original(pool)

        with patch.object(self.manager, 'ConnectionManager', side_effect=construct):
            self.assertEqual(self.network.fetch()['error'], 'memory')
        self.assertEqual(len(attempts), 1)
        self.assert_released()
        self.assertIn('body', self.network.fetch())
        self.assert_released()

    def test_persistent_constructor_failure_leaves_no_registrations_then_recovers(self):
        with patch.object(self.manager, 'ConnectionManager',
                          side_effect=MemoryError('persistent')) as constructor:
            for _ in range(20):
                self.assertEqual(self.network.fetch()['error'], 'memory')
                self.assert_released()
            self.assertEqual(constructor.call_count, 20)
            self.assertEqual(len(set(self.pools)), 20)
        self.assertIn('body', self.network.fetch())
        self.assert_released()
        self.assertIn('body', self.network.fetch())
        self.assert_released()
        self.assertIsNot(self.pools[-1], self.pools[-2])
