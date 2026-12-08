"""CircuitPython transport: configured HTTPS origin, verified TLS, bounded response lifetime."""

import os

import adafruit_requests
import adafruit_connection_manager as cm
import socketpool
import ssl
import wifi

from beacon_app import validate_headers

_HOST_CHARS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-."


def _valid_url(url):
    if not isinstance(url, str) or not url.startswith("https://"):
        return False
    for ch in url:
        code = ord(ch)
        if code < 0x21 or code > 0x7E or ch in "@?#\\":
            return False
    rest = url[8:]
    slash = rest.find("/")
    if slash <= 0:
        return False
    authority = rest[:slash]
    path = rest[slash:]
    if len(path) < 2 or "//" in path:
        return False
    if ":" in authority:
        host, port_text = authority.split(":", 1)
        if not port_text or not port_text.isdigit():
            return False
        port = int(port_text)
        if port < 1 or port > 65535:
            return False
    else:
        host = authority
    if not host or host[0] in ".-" or host[-1] in ".-" or ".." in host:
        return False
    for ch in host:
        if ch not in _HOST_CHARS:
            return False
    return True


def _dispose_dedicated_pool(pool):
    # Pinned ConnectionManager 3.1.8's release_references=True assumes a radio
    # helper registration: its key-map pop raises for raw SocketPool instances
    # before unregistering the manager. Use public socket cleanup, then remove
    # the sole raw-pool retention root even if socket cleanup raises. Keep this
    # version-specific private access confined to this compatibility adapter.
    try:
        cm.connection_manager_close_all(pool, release_references=False)
    finally:
        cm._global_connection_managers.pop(pool, None)


def fetch():
    """Return a complete HTTP outcome or a redacted failure, never credentials."""
    response = None
    pool = None
    stage = "configuration"
    try:
        ssid = os.getenv("CIRCUITPY_WIFI_SSID")
        password = os.getenv("CIRCUITPY_WIFI_PASSWORD")
        key = os.getenv("BEACON_PRODUCTION_DEVICE_KEY")
        url = os.getenv("BEACON_PRODUCTION_URL")
        if (not isinstance(ssid, str) or not ssid or len(ssid.encode("utf-8")) > 32
                or not isinstance(password, str) or not password
                or not isinstance(key, str) or len(key) != 64
                or any(c not in "0123456789abcdefABCDEF" for c in key)
                or not _valid_url(url)):
            return {"failure": "configuration", "stage": stage, "error": "none"}
        stage = "wifi"
        if not wifi.radio.connected:
            wifi.radio.connect(ssid, password)
        stage = "tls"
        context = ssl.create_default_context()
        with open("/certs/gts-roots.pem", "r") as root_file:
            context.load_verify_locations(cadata=root_file.read())
        stage = "pool"
        # A fresh dedicated pool prevents reuse even when previous cleanup failed.
        pool = socketpool.SocketPool(wifi.radio)
        session = adafruit_requests.Session(pool, context)
        # Never follow redirects so the bearer key is sent only to the configured HTTPS URL.
        stage = "request"
        response = session.get(
            url,
            timeout=8,
            allow_redirects=False,
            stream=True,
            headers={
                "Authorization": "Bearer " + key,
                "Accept": "application/json",
                "Accept-Encoding": "identity",
                "Connection": "close",
            },
        )
        stage = "headers"
        status = response.status_code
        headers = dict(response.headers)
        if type(status) is not int:
            return {"failure": "transport", "stage": stage, "error": "none"}
        if status != 200:
            # Status and headers are sufficient for retry policy. Never consume an
            # untrusted error body, which may contain sensitive diagnostics.
            return {"status": status, "headers": headers}
        length = validate_headers(status, headers)
        stage = "body"
        body = bytearray()
        for chunk in response.iter_content(chunk_size=128):
            if len(body) + len(chunk) > length:
                return {"failure": "framing", "stage": stage, "error": "none"}
            body.extend(chunk)
        if len(body) != length:
            return {"failure": "framing", "stage": stage, "error": "none"}
        stage = "complete"
        return {"status": status, "headers": headers, "body": body}
    except Exception as exc:
        # Never inspect exception text, args, or errno: they may contain credentials.
        if isinstance(exc, MemoryError):
            error = "memory"
        elif isinstance(exc, OSError):
            error = "os"
        elif isinstance(exc, ValueError):
            error = "value"
        elif isinstance(exc, RuntimeError):
            error = "runtime"
        else:
            error = "other"
        return {"failure": "transport", "stage": stage, "error": error}
    finally:
        try:
            if response is not None:
                response.close()
        except Exception:
            pass
        finally:
            if pool is not None:
                try:
                    _dispose_dedicated_pool(pool)
                except Exception:
                    pass
