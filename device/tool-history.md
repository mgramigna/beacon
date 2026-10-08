# Device tool lifecycle

Pre-cleanup recovery commit: **`085a24f6f883b46a1a30b3ff4e8e518ed04b73d5`**.

The measured findings remain in [bring-up-log.md](bring-up-log.md), including TLS limitations, memory/timing observations, physical safety, and remaining gates. Those dated observations are not current release acceptance.

## Retired completed experiment clients

- `device/network-probe.py`: the issue #36 fixed 20-cycle memory/render experiment, 75-second initial tick-wrap measurement, and old transit-only validator. S5 records completion. Its exact top-level schema rejects today's weather-bearing snapshots; its temporary `/gts-root-r4.pem` trust-file dependency is not part of deployment. It is not a safe current field acceptance tool.
- `device/production-probe.py`: the explicitly authorized one-shot issue #36 production measurement, also with an obsolete transit-only validator and a separate five-second transport implementation. S5 records the authorized fetch and trust-anchor result. Current production firmware supplies redacted fetch/timing/memory diagnostics and the production transport can run without display hardware, so maintaining a second network implementation is unnecessary.

Recover either file for investigation without restoring it to production boot:

```sh
git show 085a24f6f883b46a1a30b3ff4e8e518ed04b73d5:device/network-probe.py > /tmp/beacon-historical-network-probe.py
git show 085a24f6f883b46a1a30b3ff4e8e518ed04b73d5:device/production-probe.py > /tmp/beacon-historical-production-probe.py
```

Review before any execution: these are old experiments, not current validators. Their exception output is not suitable for sharing as redacted production diagnostics. Never reuse production credentials against a controlled test host.

## Retained ongoing tools and assets

- `first-light.py`: sparse, built-in-only display isolation for replacement panels, wiring diagnosis, and reprovisioning; successful original bring-up does not remove this need.
- `probe/server.py` and `probe/make-certs.sh`: controlled TLS and HTTP fault tools. Direct-origin framing is explicitly still an open gate; certificate behavior may need remeasurement on firmware changes. See [operating limits and safety](probe/README.md), especially the old payload sizes/schema.
- `certs/gts-root-r1.pem` and its provenance: active verified production trust anchor, referenced by transport and deployment, not disposable experiment certificates.
- `check.py`, `preview.py`, `weather-preview.svg`, and `tests/`: current syntax/import/security, controller/transport/contract, and deterministic visual gates.
- `deploy.sh`, pinned `lib/`, and `settings.toml.example`: ongoing provisioning/recovery infrastructure; the fixed deployment manifest and settings-preservation safeguards are unchanged.
