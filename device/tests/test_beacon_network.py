"""Host tests of the production transport with no hardware or network access."""

import importlib.util
import sys
import unittest
from pathlib import Path
from unittest.mock import Mock, mock_open, patch

DEVICE_DIR = Path(__file__).resolve().parents[1]


class NetworkTest(unittest.TestCase):
    def setUp(self):
        self.settings = {
            'CIRCUITPY_WIFI_SSID': 'test-network',
            'CIRCUITPY_WIFI_PASSWORD': 'private-password',
            'BEACON_PRODUCTION_DEVICE_KEY': 'ab' * 32,
            'BEACON_PRODUCTION_URL': 'https://beacon-api.example.test/v1/snapshot',
        }
        self.modules = {name: Mock() for name in (
            'adafruit_requests', 'adafruit_connection_manager',
            'socketpool', 'ssl', 'wifi',
        )}
        with patch.dict(sys.modules, self.modules), patch.object(
                sys, 'path', [str(DEVICE_DIR)] + sys.path):
            spec = importlib.util.spec_from_file_location(
                'network_under_test', DEVICE_DIR / 'beacon_network.py')
            self.network = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(self.network)
        self.radio = self.modules['wifi'].radio
        self.radio.connected = False
        self.pool = self.modules['socketpool'].SocketPool.return_value
        self.registry = {self.pool: Mock()}
        self.modules['adafruit_connection_manager']._global_connection_managers = self.registry
        self.context = self.modules['ssl'].create_default_context.return_value
        self.session = self.modules['adafruit_requests'].Session.return_value
        self.response = self.session.get.return_value
        self.response.status_code = 200
        self.response.headers = {'Content-Type': 'application/json', 'Content-Length': '2'}
        self.response.iter_content.return_value = iter((b'{', b'}'))
        self.close_pool = self.modules['adafruit_connection_manager'].connection_manager_close_all
        self.root_file = mock_open(read_data='test trust anchor')
        self.getenv = self.enterContext(patch.object(
            self.network.os, 'getenv', side_effect=self.settings.get))
        self.enterContext(patch('builtins.open', self.root_file))

    def assert_cleaned_up(self):
        self.response.close.assert_called_once_with()
        self.close_pool.assert_called_once_with(self.pool, release_references=False)
        self.assertNotIn(self.pool, self.registry)

    def test_production_request_tls_and_success_cleanup(self):
        self.settings['BEACON_URL'] = 'https://untrusted.invalid/'
        self.assertEqual(self.network.fetch(), {
            'status': 200, 'headers': self.response.headers, 'body': bytearray(b'{}'),
        })
        self.radio.connect.assert_called_once_with('test-network', 'private-password')
        self.modules['ssl'].create_default_context.assert_called_once_with()
        self.root_file.assert_called_once_with('/certs/gts-roots.pem', 'r')
        self.context.load_verify_locations.assert_called_once_with(cadata='test trust anchor')
        self.modules['socketpool'].SocketPool.assert_called_once_with(self.radio)
        self.modules['adafruit_connection_manager'].get_radio_socketpool.assert_not_called()
        self.modules['adafruit_connection_manager'].get_connection_manager.assert_not_called()
        self.modules['adafruit_requests'].Session.assert_called_once_with(self.pool, self.context)
        self.session.get.assert_called_once_with(
            'https://beacon-api.example.test/v1/snapshot', timeout=8,
            allow_redirects=False, stream=True, headers={
                'Authorization': 'Bearer ' + self.settings['BEACON_PRODUCTION_DEVICE_KEY'],
                'Accept': 'application/json', 'Accept-Encoding': 'identity',
                'Connection': 'close',
            })
        self.response.iter_content.assert_called_once_with(chunk_size=128)
        self.assert_cleaned_up()

    def test_connected_radio_does_not_reconnect(self):
        self.radio.connected = True
        self.assertIn('body', self.network.fetch())
        self.radio.connect.assert_not_called()
        self.assert_cleaned_up()

    def test_invalid_settings_fail_closed(self):
        invalid = {
            'CIRCUITPY_WIFI_SSID': (None, '', 12, 'x' * 33, 'é' * 17),
            'CIRCUITPY_WIFI_PASSWORD': (None, '', 12),
            'BEACON_PRODUCTION_DEVICE_KEY': (None, '', 12, 'a' * 63, 'a' * 65, 'g' * 64),
            'BEACON_PRODUCTION_URL': (
                None,
                '',
                12,
                'http://beacon-api.example.test/v1/snapshot',
                'https://',
                'https://beacon-api.example.test',
                'https://beacon-api.example.test/',
                'https://beacon-api.example.test//v1/snapshot',
                'https://user@beacon-api.example.test/v1/snapshot',
                'https://beacon-api.example.test/v1/snapshot?x=1',
                'https://beacon-api.example.test/v1/snapshot#frag',
                'https://beacon-api.example.test/v1/snapshot ',
                'https://beacon-api.example.test:0/v1/snapshot',
                'https://beacon-api.example.test:65536/v1/snapshot',
                'https://beacon-api.example.test:abc/v1/snapshot',
                'https://.example.test/v1/snapshot',
                'https://example..test/v1/snapshot',
                'https://example.test./v1/snapshot',
            ),
        }
        for name, values in invalid.items():
            for value in values:
                with self.subTest(name=name, value=value), patch.dict(self.settings, {name: value}):
                    self.assertEqual(self.network.fetch(), {'failure': 'configuration', 'stage': 'configuration', 'error': 'none'})
        self.radio.connect.assert_not_called()
        self.modules['ssl'].create_default_context.assert_not_called()
        self.modules['adafruit_connection_manager'].get_radio_socketpool.assert_not_called()
        self.session.get.assert_not_called()
        self.response.close.assert_not_called()
        self.close_pool.assert_not_called()

    def test_exception_categories_at_each_operation_stage(self):
        operations = (
            ('configuration', self.getenv),
            ('wifi', self.radio.connect),
            ('tls', self.context.load_verify_locations),
            ('pool', self.modules['socketpool'].SocketPool),
            ('pool', self.modules['adafruit_requests'].Session),
            ('request', self.session.get),
            ('headers', None),
            ('body', self.response.iter_content),
        )
        categories = (
            (MemoryError, 'memory'), (OSError, 'os'), (ValueError, 'value'),
            (RuntimeError, 'runtime'), (TypeError, 'other'),
        )
        for stage, operation in operations:
            for exception, error in categories:
                with self.subTest(stage=stage, exception=exception):
                    secret_error = exception(str(self.settings))
                    if operation is None:
                        with patch.object(self.network, 'validate_headers',
                                          side_effect=secret_error):
                            outcome = self.network.fetch()
                    else:
                        original = operation.side_effect
                        operation.side_effect = secret_error
                        try:
                            outcome = self.network.fetch()
                        finally:
                            operation.side_effect = original
                    self.assertEqual(outcome, {
                        'failure': 'transport', 'stage': stage, 'error': error,
                    })
                    for secret in self.settings.values():
                        self.assertNotIn(secret, repr(outcome))

    def test_invalid_status_has_no_exception_category(self):
        self.response.status_code = '200'
        self.assertEqual(self.network.fetch(), {
            'failure': 'transport', 'stage': 'headers', 'error': 'none',
        })
        self.response.iter_content.assert_not_called()
        self.assert_cleaned_up()

    def test_pre_response_error_redacts_secrets_and_releases_pool(self):
        self.session.get.side_effect = RuntimeError(str(self.settings))
        self.assertEqual(self.network.fetch(), {'failure': 'transport', 'stage': 'request', 'error': 'runtime'})
        self.response.close.assert_not_called()
        self.close_pool.assert_called_once_with(self.pool, release_references=False)
        self.assertNotIn(self.pool, self.registry)

    def test_wifi_error_redacts_secrets_without_pool(self):
        self.radio.connect.side_effect = RuntimeError(str(self.settings))
        self.assertEqual(self.network.fetch(), {'failure': 'transport', 'stage': 'wifi', 'error': 'runtime'})
        self.session.get.assert_not_called()
        self.response.close.assert_not_called()
        self.close_pool.assert_not_called()

    def test_missing_trust_anchor_fails_closed(self):
        self.root_file.side_effect = OSError('missing anchor')
        self.assertEqual(self.network.fetch(), {'failure': 'transport', 'stage': 'tls', 'error': 'os'})
        self.modules['adafruit_connection_manager'].get_radio_socketpool.assert_not_called()
        self.session.get.assert_not_called()
        self.close_pool.assert_not_called()

    def test_body_read_error_redacts_and_cleans_up(self):
        def chunks():
            yield b'{'
            raise OSError(str(self.settings))
        self.response.iter_content.return_value = chunks()
        self.assertEqual(self.network.fetch(), {'failure': 'transport', 'stage': 'body', 'error': 'os'})
        self.assert_cleaned_up()

    def test_redirect_reported_without_following_or_reading_body(self):
        for location in ('https://untrusted.invalid/', 'http://beacon-api.example.test/'):
            with self.subTest(location=location):
                self.response.reset_mock()
                self.session.get.reset_mock()
                self.close_pool.reset_mock()
                self.response.status_code = 302
                self.response.headers['Location'] = location
                self.assertEqual(self.network.fetch(), {
                    'status': 302, 'headers': dict(self.response.headers),
                })
                self.session.get.assert_called_once()
                self.response.iter_content.assert_not_called()
                self.assert_cleaned_up()

    def test_error_status_headers_returned_without_body_and_cleaned_up(self):
        for status in (401, 403, 429, 500, 503):
            with self.subTest(status=status):
                self.response.reset_mock()
                self.session.get.reset_mock()
                self.close_pool.reset_mock()
                self.response.status_code = status
                self.response.headers = {'Retry-After': '90'}
                self.assertEqual(self.network.fetch(), {
                    'status': status, 'headers': {'Retry-After': '90'},
                })
                self.response.iter_content.assert_not_called()
                self.assert_cleaned_up()

    def test_oversized_declared_body_rejected_before_read(self):
        self.response.headers['Content-Length'] = '8193'
        self.assertEqual(self.network.fetch(), {'failure': 'transport', 'stage': 'headers', 'error': 'value'})
        self.response.iter_content.assert_not_called()
        self.assert_cleaned_up()

    def test_body_exceeding_declared_length_rejected(self):
        self.response.iter_content.return_value = iter((b'{}', b'x'))
        self.assertEqual(self.network.fetch(), {'failure': 'framing', 'stage': 'body', 'error': 'none'})
        self.assert_cleaned_up()

    def test_truncated_body_rejected(self):
        self.response.iter_content.return_value = iter((b'{',))
        self.assertEqual(self.network.fetch(), {'failure': 'framing', 'stage': 'body', 'error': 'none'})
        self.assert_cleaned_up()

    def test_cleanup_errors_do_not_replace_success_or_skip_pool_cleanup(self):
        self.response.close.side_effect = OSError('close failed')
        self.close_pool.side_effect = OSError('pool close failed')
        self.assertIn('body', self.network.fetch())
        self.assert_cleaned_up()

    def test_cleanup_errors_do_not_replace_failure(self):
        self.response.iter_content.side_effect = OSError(str(self.settings))
        self.response.close.side_effect = OSError('close failed')
        self.close_pool.side_effect = OSError('pool close failed')
        self.assertEqual(self.network.fetch(), {'failure': 'transport', 'stage': 'body', 'error': 'os'})
        self.assert_cleaned_up()


if __name__ == '__main__':
    unittest.main()
