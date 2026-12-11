#!/usr/bin/env python3
"""Standalone host check for Beacon's CircuitPython application."""

import ast
import re
import subprocess
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent
PRODUCTION_FILES = tuple(ROOT / name for name in ("code.py", "beacon_app.py", "beacon_network.py", "beacon_diagnostics.py"))
DIAGNOSTIC_FILES = (ROOT / "first-light.py",)
BOARD_FILES = PRODUCTION_FILES + DIAGNOSTIC_FILES
HOST_TOOL_FILES = (ROOT / "probe" / "server.py", ROOT / "preview.py", ROOT / "screenshots.py")
CIRCUITPYTHON_MODULES = {
    "board",
    "displayio",
    "framebufferio",
    "rgbmatrix",
    "time",
    "gc",
    "json",
    "os",
    "socketpool",
    "ssl",
    "wifi",
    "struct",
    "microcontroller",
}
LOCAL_MODULES = {path.stem for path in PRODUCTION_FILES}
SECRET_FILE_NAMES = {"settings.toml", "secrets.py"}
SECRET_PATTERNS = (
    re.compile(rb"BEACON_PRODUCTION_DEVICE_KEY\s*=\s*['\"][^'\"\r\n]+"),
    re.compile(rb"BEACON_PRODUCTION_URL\s*=\s*['\"][^'\"\r\n]+"),
    re.compile(rb"CIRCUITPY_WIFI_PASSWORD\s*=\s*['\"][^'\"\r\n]+"),
)


def tracked_files():
    result = subprocess.run(
        ["git", "-C", str(ROOT.parent), "ls-files", "-z"],
        check=True,
        capture_output=True,
    )
    return [ROOT.parent / name.decode() for name in result.stdout.split(b"\0") if name]


def check_syntax():
    for source in BOARD_FILES + HOST_TOOL_FILES:
        compile(source.read_bytes(), str(source), "exec")


def check_imports():
    vendored = {path.stem for path in (ROOT / "lib").glob("*.mpy")}
    allowed = CIRCUITPYTHON_MODULES | LOCAL_MODULES | vendored
    for source in BOARD_FILES:
        tree = ast.parse(source.read_text(), filename=str(source))
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                names = [alias.name.split(".")[0] for alias in node.names]
            elif isinstance(node, ast.ImportFrom) and node.module:
                names = [node.module.split(".")[0]]
            else:
                continue
            unknown = set(names) - allowed
            if unknown:
                raise RuntimeError("%s: unresolved imports: %s" % (source, sorted(unknown)))


def check_micropython_builtins():
    # Host tests run on CPython, which accepts constructs the CircuitPython
    # runtime rejects. Reject the known gaps here so they fail the gate before
    # deployment. Currently: next(iterable, default) — MicroPython's next()
    # takes exactly one argument.
    for source in BOARD_FILES:
        tree = ast.parse(source.read_text(), filename=str(source))
        for node in ast.walk(tree):
            if (isinstance(node, ast.Call) and isinstance(node.func, ast.Name)
                    and node.func.id == 'next' and len(node.args) > 1):
                raise RuntimeError(
                    "%s:%d: two-argument next() is not supported by CircuitPython"
                    % (source, node.lineno))


def check_secrets():
    for path in tracked_files():
        if path.name in SECRET_FILE_NAMES:
            raise RuntimeError("local settings file is tracked: %s" % path)
        # git ls-files includes tracked deletions until the cleanup is committed.
        if not path.exists():
            continue
        data = path.read_bytes()
        for pattern in SECRET_PATTERNS:
            if pattern.search(data):
                raise RuntimeError("possible committed secret in %s" % path)


def run_tests():
    suite = unittest.defaultTestLoader.discover(str(ROOT / "tests"))
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    if not result.wasSuccessful():
        raise RuntimeError("application behavior tests failed")


def check_preview():
    sys.path.insert(0, str(ROOT))
    from preview import render

    path = ROOT / "weather-preview.svg"
    if not path.exists() or path.read_text() != render():
        raise RuntimeError("weather preview is stale; run python3 device/preview.py")


def main():
    checks = (
        ("syntax", check_syntax),
        ("imports", check_imports),
        ("micropython", check_micropython_builtins),
        ("behavior", run_tests),
        ("preview", check_preview),
        ("secrets", check_secrets),
    )
    for name, check in checks:
        check()
        print("DEVICE_CHECK", name, "PASS")
    print("DEVICE_CHECK COMPLETE")


if __name__ == "__main__":
    main()
