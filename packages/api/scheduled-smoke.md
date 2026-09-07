# Experimental local scheduled snapshot smoke runner

This is **not finished live mode**. Default `dev` and tests remain offline. This opt-in runner uses real MBTA V3 access, the scheduled/reconciled outcomes layer with the closed `IdentityEvidence.v3Gate` (ordinary live V3 predictions still carry no proven service day and remain omitted with `invalid_records`), and the existing authenticated `/v1/snapshot` endpoint. No cache, coordinator, or retained evidence is added. Each authenticated request can make up to 24 upstream requests within the shared five-second budget. Use sparingly; do not expose or proxy this listener publicly.

From the repository root, with Node >=24 and dependencies installed:

1. Put `MBTA_API_KEY` and `DEVICE_KEY` in the root `.env` (gitignored). Both are required. `DEVICE_KEY` must be 64 hexadecimal characters; use a securely generated key, not an example value. Never commit or paste credentials into logs.
2. Start explicitly:

   ```sh
   bun run smoke:scheduled
   ```

   The command invokes `node --env-file=.env packages/api/src/scheduled-smoke-main.ts`. Node loads credentials; existing shell environment variables take precedence. Invalid/missing credentials abort before listening. Only `127.0.0.1:8787` is bound.

3. In another terminal, set `DEVICE_KEY` securely to the same value (the startup process does not export its environment to your shell), then:

   ```sh
   curl --fail-with-body -H "Authorization: Bearer ${DEVICE_KEY:?set DEVICE_KEY securely first}" \
     http://127.0.0.1:8787/v1/snapshot
   ```

   Without a matching key the endpoint returns 401. The placeholder references your shell variable, not a literal example secret. Avoid shell tracing and shared machines where command arguments can be inspected.

4. Stop with Ctrl-C (or SIGTERM). The Node adapter disposes its scope, allows graceful request shutdown, and interrupts remaining request work.

Predictions do not establish service day and are not promoted to realtime departures. Scheduled results can be degraded, empty, or unavailable; successful HTTP status does not prove upstream coverage or usable departures. This runner has not been validated against live MBTA here. Tests inject an offline transport and cover fail-closed configuration and listener disposal. It is not a production server, rate limiter, or full live-mode implementation.
