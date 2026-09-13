"""CircuitPython transport: fixed origin, verified TLS, bounded response lifetime."""

import os

import adafruit_requests
from adafruit_connection_manager import connection_manager_close_all
import socketpool
import ssl
import wifi

from beacon_app import validate_headers

URL = "https://beacon-api-psi.vercel.app/v1/snapshot"


def fetch():
    """Return a complete HTTP outcome or a redacted failure, never credentials."""
    response = None
    pool = None
    try:
        ssid = os.getenv("CIRCUITPY_WIFI_SSID")
        password = os.getenv("CIRCUITPY_WIFI_PASSWORD")
        key = os.getenv("BEACON_PRODUCTION_DEVICE_KEY")
        if (not isinstance(ssid, str) or not ssid or len(ssid.encode("utf-8")) > 32
                or not isinstance(password, str) or not password
                or not isinstance(key, str) or len(key) != 64
                or any(c not in "0123456789abcdefABCDEF" for c in key)):
            return {"failure": "configuration"}
        if not wifi.radio.connected:
            wifi.radio.connect(ssid, password)
        context = ssl.create_default_context()
        with open("/certs/gts-root-r1.pem", "r") as root_file:
            context.load_verify_locations(cadata=root_file.read())
        pool = socketpool.SocketPool(wifi.radio)
        session = adafruit_requests.Session(pool, context)
        # No configurable URL or redirect destination can receive the bearer key.
        response = session.get(
            URL,
            timeout=2,
            allow_redirects=False,
            stream=True,
            headers={
                "Authorization": "Bearer " + key,
                "Accept": "application/json",
                "Accept-Encoding": "identity",
                "Connection": "close",
            },
        )
        status = response.status_code
        headers = dict(response.headers)
        if type(status) is not int:
            return {"failure": "transport"}
        if status != 200:
            # Status and headers are sufficient for retry policy. Never consume an
            # untrusted error body, which may contain sensitive diagnostics.
            return {"status": status, "headers": headers}
        length = validate_headers(status, headers)
        body = bytearray()
        for chunk in response.iter_content(chunk_size=128):
            if len(body) + len(chunk) > length:
                return {"failure": "framing"}
            body.extend(chunk)
        if len(body) != length:
            return {"failure": "framing"}
        return {"status": status, "headers": headers, "body": body}
    except Exception:
        # Do not stringify exceptions: library messages can include request data.
        return {"failure": "transport"}
    finally:
        try:
            if response is not None:
                response.close()
        except Exception:
            pass
        finally:
            if pool is not None:
                try:
                    connection_manager_close_all(pool, release_references=True)
                except Exception:
                    pass
