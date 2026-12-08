# Controlled TLS / framing diagnostics (host-side)

Retained for firmware/library changes and the direct-origin framing check still open in [the bring-up log](../bring-up-log.md). These tools are **not deployed** and are not a production snapshot service or an automated acceptance gate.

- `make-certs.sh` generates a private test CA and valid, wrong-host, expired, and future leaf certificates. It **deletes its output directory** first; use only a dedicated disposable directory. The default IP discovery uses macOS `ipconfig`; supply an IP explicitly elsewhere. Review fixed certificate dates before a new test.
- `server.py` serves controlled TLS endpoints on ports 8443–8446 and plaintext on 8080. It binds **all interfaces**: use only an isolated trusted network/firewall, never public exposure. `--only-cert valid --port 8443` avoids the other listeners. Stop with Ctrl-C.

Example host setup (replace the example IP with the host's reachable LAN IP):

```sh
bash device/probe/make-certs.sh /tmp/beacon-probe-certs 192.0.2.1
python3 device/probe/server.py --cert-dir /tmp/beacon-probe-certs --only-cert valid
```

Use a separately reviewed, owner-operated CircuitPython REPL session for controlled TLS requests; keep the panel disconnected for board-only tests. Trust only the generated `root.pem` in a temporary test context, never replace the production CA or point `BEACON_PRODUCTION_URL` at this server. Do not send a production bearer key to this server; no authorization is required. Keep chain and hostname verification enabled. Close responses and release the socket pool after each test. Never copy generated private keys to the board or repository. Delete the disposable certificate directory after testing.

## Limits of the retained fault fixtures

`/valid-max` and `/wrong-version` are historical **transit-only** payloads from issue #36, not current contract fixtures. `/valid-max` is 4090 bytes, and `/oversized` is 4097 bytes: the latter exceeds the old 4096-byte cap, **not today's 8192-byte cap**. Neither endpoint proves current snapshot acceptance or maximum-body rejection. Keep current contract acceptance in `device/tests` and the API-owned fixtures; do not repurpose these historical payloads as release fixtures.

`/unknown-length`, `/chunked`, `/truncated`, `/malformed`, `/gzip`, `/html`, and `/stall` remain useful controlled transport faults. Test directly rather than through an HTTP proxy that can normalize framing. A rejection alone does not prove the intended fault was detected (the old payload also fails the current schema); record the specific observed transport boundary and timing. The valid/wrong/expired/future certificate listeners remain useful independently of payload validation. Certificate-date enforcement on the pinned board was absent in S5; do not assume a host TLS result describes the board.

The completed issue #36 board clients were retired, not generalized into new diagnostic firmware. For their exact historical versions and limitations, see [tool history](../tool-history.md). For current production board-only checks, use the [device README](../README.md#ongoing-diagnostics).
