# Server snapshot fixtures

These compact JSON files are representative strict v1 responses encoded with the server field names and bounds. They cover deterministic `available`, `stale`, `partial`, and `unavailable` weather, plus extreme allowed values and a Boston-local-midnight time boundary, while retaining a useful clock and independent transit outcomes. They are inputs for later firmware contract tests; issue #49 makes no device changes.

`test/weather.test.ts` decodes every fixture with the strict production `Snapshot` schema, re-encodes it with the production JSON encoder, compares the parsed representations, and enforces the 4,096-byte wire budget. This makes fixture regeneration reviewable and prevents hand-edited fixtures from drifting from the server contract.
