#!/usr/bin/env python3
"""Controlled LAN-only TLS/HTTP fault server for the CircuitPython board probe."""

from __future__ import annotations

import argparse
import gzip
import json
import signal
import socketserver
import ssl
import threading
import time
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from typing import ClassVar

HOST = "0.0.0.0"
PORTS = {"valid": 8443, "wrong": 8444, "expired": 8445, "future": 8446}


def departure(at: int) -> dict[str, object]:
    return {
        "departureAt": at,
        "source": "predicted",
        "validatedAt": 1_800_000_000,
        "validUntil": 1_800_000_120,
        "flags": ["stale", "delayed_uncertain"],
    }


def snapshot(version: int = 1) -> dict[str, object]:
    services = {}
    for index, name in enumerate(("green_b_inbound", "green_b_outbound", "65_inbound")):
        services[name] = {
            "state": "available",
            "reasons": [
                "estimated",
                "scheduled",
                "stale",
                "delayed_uncertain",
                "realtime_unavailable",
                "lookup_failed",
                "invalid_records",
            ],
            "departures": [departure(1_800_000_030 + index * 300 + item * 60) for item in range(3)],
        }
    return {
        "version": version,
        "clock": {"referenceAt": 1_800_000_000, "utcOffsetSeconds": -18_000},
        "services": services,
    }


def padded_json(value: object, target: int = 4090) -> bytes:
    encoded = json.dumps(value, separators=(",", ":")).encode()
    if len(encoded) > target:
        raise ValueError(f"payload is already {len(encoded)} bytes")
    return encoded[:-1] + (b" " * (target - len(encoded))) + encoded[-1:]


MAX_SNAPSHOT = padded_json(snapshot())
WRONG_VERSION = json.dumps(snapshot(version=2), separators=(",", ":")).encode()


class ProbeHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "BeaconProbe/1"

    def log_message(self, message: str, *args: object) -> None:
        print(f"[{self.server.server_address[1]}] {self.client_address[0]} {message % args}", flush=True)

    def _fixed(self, body: bytes, content_type: str = "application/json", **headers: str) -> None:
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Connection", "close")
        for name, value in headers.items():
            self.send_header(name.replace("_", "-"), value)
        self.end_headers()
        self.wfile.write(body)
        self.wfile.flush()
        self.close_connection = True

    def do_GET(self) -> None:  # noqa: N802 - BaseHTTPRequestHandler API
        print(
            f"request path={self.path!r} authorization_present={'Authorization' in self.headers}",
            flush=True,
        )
        if self.path == "/valid-max":
            self._fixed(MAX_SNAPSHOT)
        elif self.path == "/oversized":
            self._fixed(b"{" + (b" " * 4095) + b"}")
        elif self.path == "/unknown-length":
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(MAX_SNAPSHOT)
            self.wfile.flush()
            self.close_connection = True
        elif self.path == "/chunked":
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Transfer-Encoding", "chunked")
            self.send_header("Connection", "close")
            self.end_headers()
            for start in range(0, len(MAX_SNAPSHOT), 257):
                chunk = MAX_SNAPSHOT[start : start + 257]
                self.wfile.write(f"{len(chunk):x}\r\n".encode() + chunk + b"\r\n")
            self.wfile.write(b"0\r\n\r\n")
            self.wfile.flush()
            self.close_connection = True
        elif self.path == "/truncated":
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(MAX_SNAPSHOT)))
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(MAX_SNAPSHOT[:500])
            self.wfile.flush()
            self.close_connection = True
        elif self.path == "/malformed":
            self._fixed(b'{"version":1,"clock":')
        elif self.path == "/gzip":
            self._fixed(gzip.compress(MAX_SNAPSHOT), Content_Encoding="gzip")
        elif self.path == "/html":
            self._fixed(b"<html><body>platform error</body></html>", "text/html")
        elif self.path == "/wrong-version":
            self._fixed(WRONG_VERSION)
        elif self.path == "/stall":
            time.sleep(8)
            try:
                self._fixed(MAX_SNAPSHOT)
            except (BrokenPipeError, ConnectionResetError, ssl.SSLError):
                pass
        else:
            self.send_error(404)


class ThreadedServer(socketserver.ThreadingMixIn, socketserver.TCPServer):
    allow_reuse_address = True
    daemon_threads = True


class RunningServer:
    threads: ClassVar[list[threading.Thread]] = []
    servers: ClassVar[list[ThreadedServer]] = []

    @classmethod
    def start(cls, cert_dir: Path, name: str, port: int) -> None:
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(cert_dir / f"{name}.pem", cert_dir / f"{name}.key")
        cls._serve(name, port, context)
        print(f"{name}: https://{HOST}:{port}", flush=True)

    @classmethod
    def start_plain(cls, port: int) -> None:
        cls._serve("plain", port)
        print(f"plain: http://{HOST}:{port}", flush=True)

    @classmethod
    def _serve(cls, name: str, port: int, context: ssl.SSLContext | None = None) -> None:
        server = ThreadedServer((HOST, port), ProbeHandler)
        if context is not None:
            server.socket = context.wrap_socket(server.socket, server_side=True)
        thread = threading.Thread(target=server.serve_forever, name=f"probe-{name}", daemon=True)
        thread.start()
        cls.servers.append(server)
        cls.threads.append(thread)

    @classmethod
    def stop(cls) -> None:
        for server in cls.servers:
            server.shutdown()
            server.server_close()
        for thread in cls.threads:
            thread.join(timeout=2)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--cert-dir", type=Path, default=Path("/tmp/beacon-probe-certs"))
    parser.add_argument("--only-cert", choices=tuple(PORTS))
    parser.add_argument("--port", type=int, default=8443)
    args = parser.parse_args()
    if args.only_cert:
        RunningServer.start(args.cert_dir, args.only_cert, args.port)
    else:
        for name, port in PORTS.items():
            RunningServer.start(args.cert_dir, name, port)
        RunningServer.start_plain(8080)

    stop = threading.Event()
    signal.signal(signal.SIGINT, lambda *_: stop.set())
    signal.signal(signal.SIGTERM, lambda *_: stop.set())
    print("Probe server ready; press Ctrl-C to stop", flush=True)
    try:
        while not stop.wait(1):
            pass
    finally:
        RunningServer.stop()


if __name__ == "__main__":
    main()
