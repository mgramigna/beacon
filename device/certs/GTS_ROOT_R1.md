# GTS Root R1 trust anchor

Beacon's pinned MatrixPortal S3 / CircuitPython 10.3.0 build did not validate the deployed Vercel certificate chain with `ssl.create_default_context()` alone. The same board validated the chain when this official Google Trust Services root was loaded with `SSLContext.load_verify_locations(cadata=...)`.

- Official source: <https://pki.goog/repo/certs/gtsr1.pem>
- Retrieved and board-validated: 2026-09-12
- Subject and issuer: `C=US, O=Google Trust Services LLC, CN=GTS Root R1`
- Validity: 2016-06-22 00:00:00 UTC through 2036-06-22 00:00:00 UTC
- SHA-256 fingerprint: `D9:47:43:2A:BD:E7:B7:FA:90:FC:2E:6B:59:10:1B:12:80:E0:E1:C7:E4:E4:0F:A3:C6:88:7F:FF:57:A7:F4:CF`

This is a CA trust anchor, not a leaf or intermediate pin. Missing/malformed trust data and handshake failures must fail closed. Authenticated requests are restricted to the exact HTTPS Beacon API origin and must not follow redirects. Revalidate on the real board after firmware, library, root, hostname, hosting, or observed certificate-chain changes and at least quarterly. Replacement trust must be obtained independently from the CA and verified before deployment; never weaken verification to recover availability.

CircuitPython 10.3.0 omits certificate date checks. The accepted residual risk and empirical tests are recorded in `device/bring-up-log.md`.
