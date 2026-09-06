# Beacon API hosting: Workers, VPS, and Vercel Hobby

Research for [#3](https://github.com/mgramigna/beacon/issues/3). This is a source-based comparison, **not a hosting decision or a deployed compatibility test**.

## Bottom line

All three are plausible for a small, read-only JSON API. **Vercel Hobby is a credible free option for a personal, noncommercial Beacon**, using a Node.js function and request-driven refresh. Prefer a **direct Effect Web Request/Response adapter on Workers** if avoiding server operations matters and its platform model fits; prefer **Bun/Node on the existing VPS** if a continuously running refresh loop and familiar deployment matter. Keep the API, upstream client, and freshness policy independent of the entrypoint. Do not adopt Alchemy's example unchanged: its inspected Effect dependency predates Beacon's release candidate.

Before choosing, run the same tiny authenticated HttpApi on the shortlisted targets and fetch it from the actual Matrix Portal S3. Workers CPU consumption, Vercel resource allowances, and the device's TLS behavior are decision gates, not verified successes.

## Evidence and scope

- Beacon at `12dc1f9`: root `package.json` pins `effect`, `@effect/platform-bun`, and the Node platform catalog entry to **4.0.0-rc.112**. Bun is `1.4.2`; Node engine is `>=24`. This is a scaffold, not an existing API implementation; a catalog entry is not proof of an installed or deployed Node adapter.
- Effect reference inspected first: [commit 9f37e58](https://github.com/Effect-TS/effect/tree/9f37e58d00e06150d96af48fffe780947ca0d519), whose package version is rc.112.
- Alchemy reference inspected first: [commit 02d49dc](https://github.com/alchemy-run/alchemy/tree/02d49dc896f23e8442902b8bb652b81f6144f308), package `2.0.0-beta.65`, lockfile Effect `4.0.0-beta.100`. It exists in the local reference directory but is not in this session's configured-reference listing.
- Official web pages returned HTTP 403 and web search failed. Cloudflare and Adafruit documentation/source were retrieved through GitHub's API instead. No installed-package fallback was needed. Cloudflare snapshot: [e65ba8b](https://github.com/cloudflare/cloudflare-docs/tree/e65ba8b1fa64a5dc7c5c42a96c455398945cdf5e). These are source snapshots, not a guarantee that pricing or firmware behavior will remain unchanged.
- Vercel follow-up: official documentation was accessible directly through its `.md` endpoints. The [Hobby page](https://vercel.com/docs/plans/hobby.md) reports `last_updated: 2026-08-31`, and the [Node runtime page](https://vercel.com/docs/functions/runtimes/node-js.md) reports `2026-08-11`. Vercel links below are live documentation, not immutable snapshots; recheck allowances before deploying.
- No deployment, bundle benchmark, VPS inventory, hardware test, or credentials provisioning was performed.

## Runtime and HTTP compatibility

### Workers

Effect rc.112 has [`HttpRouter.toWebHandler`](https://github.com/Effect-TS/effect/blob/9f37e58d00e06150d96af48fffe780947ca0d519/packages/effect/src/unstable/http/HttpRouter.ts), adapting a router layer to Web Request/Response handling. This is the appropriate seam for a Worker `fetch` entrypoint; do not start Bun or Node's listening HTTP server inside Workers.

[`HttpApiBuilder.layer`](https://github.com/Effect-TS/effect/blob/9f37e58d00e06150d96af48fffe780947ca0d519/packages/effect/src/unstable/httpapi/HttpApiBuilder.ts) requires `HttpRouter`, the API groups, and **FileSystem, Path, HttpPlatform, and Etag.Generator**, even for a JSON-only API. `toWebHandler` supplies the router, not these platform services. [`HttpServer.layerServices`](https://github.com/Effect-TS/effect/blob/9f37e58d00e06150d96af48fffe780947ca0d519/packages/effect/src/unstable/http/HttpServer.ts) supplies the four platform services using a no-op filesystem. This is a candidate bridge for JSON-only endpoints, not real file I/O: it is documented under testing. File serving, multipart persistence, and filesystem-dependent dependencies need separate evaluation.

Alchemy's [`Cloudflare/Workers/HttpServer.ts`](https://github.com/alchemy-run/alchemy/blob/02d49dc896f23e8442902b8bb652b81f6144f308/packages/alchemy/src/Cloudflare/Workers/HttpServer.ts) adapts Worker requests to Effect HTTP effects. Its request adapter supplies the request services, not those four platform services. The [monorepo example](https://github.com/alchemy-run/alchemy/blob/02d49dc896f23e8442902b8bb652b81f6144f308/examples/monorepo-single-stack/backend/src/Service.ts) demonstrates intent, **not rc.112 compatibility**. Ambient layers could supply services elsewhere; the finding is adapter-local, not proof that every Alchemy deployment fails.

Suggested spike: provide group implementations and platform services to the API layer, adapt using `toWebHandler`, pass Worker bindings explicitly to configuration, and deploy through Wrangler. Verify handler lifecycle/disposal, cancellation, cold initialization, and binding isolation. Never capture one request's credentials or mutable request state in a global layer. Do not assume Node compatibility flags make Bun APIs available.

### VPS

The same reference contains native [`BunHttpServer`](https://github.com/Effect-TS/effect/blob/9f37e58d00e06150d96af48fffe780947ca0d519/packages/platform/bun/src/BunHttpServer.ts) and [`NodeHttpServer`](https://github.com/Effect-TS/effect/blob/9f37e58d00e06150d96af48fffe780947ca0d519/packages/platform/node/src/NodeHttpServer.ts) adapters. These supply a real listening-server path and native platform integration. Keep application layers shared and select the matching platform layer only at the entrypoint.

Proposed deployment: supervised service/container, loopback HTTP behind a public HTTPS reverse proxy, health check, automatic restart, graceful shutdown, and rollback to a pinned build. This is an operational design, not a verified description of the existing VPS. Its OS, runtime availability, spare RAM/CPU, firewall, proxy, backup policy, and bill remain unknown.

## Refresh, storage, and isolation

| Concern                      | Workers                                                                            | VPS                                                                             |
| ---------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Small initial implementation | Fetch upstream on demand; bounded TTL cache and timeout                            | Same, with process-local cache                                                  |
| Continuous refresh           | Do not rely on an immortal fiber/timer                                             | A scoped Effect refresh loop can live with the supervised process               |
| Scheduled refresh            | Cron has minute-resolution expressions and UTC scheduling; not a sub-minute ticker | Process schedule or OS scheduler; restart behavior must be explicit             |
| Cache scope                  | Cache API content is local to a data center, not globally replicated               | In-memory state belongs to one process and disappears on restart                |
| Shared state                 | Add explicit storage/coordination only if needed                                   | Multiple replicas need shared storage/coordination too                          |
| Request isolation            | Isolates can serve concurrent requests; globals are not per-device state           | Concurrent requests share the process; same prohibition on global request state |

Cloudflare [Cache API source](https://github.com/cloudflare/cloudflare-docs/blob/e65ba8b1fa64a5dc7c5c42a96c455398945cdf5e/src/content/docs/workers/runtime-apis/cache.mdx) explicitly documents data-center locality. A Cron invocation filling its local cache does **not** establish a globally warm cache. [Cron documentation](https://github.com/cloudflare/cloudflare-docs/blob/e65ba8b1fa64a5dc7c5c42a96c455398945cdf5e/src/content/docs/workers/configuration/cron-triggers.mdx) documents UTC and configuration propagation up to 15 minutes. Neither should be treated as a precise display clock.

Recommendation: start with request-driven refresh for one display, coalesce concurrent misses within each runtime, and assume duplicate upstream requests remain possible across runtimes. Return `generatedAt`/upstream freshness metadata; define maximum stale age and an explicit unavailable response. Device polling, cache TTL, and upstream refresh are separate knobs. Preserve last-known data only with a visible stale indicator and a bound. Apply timeouts, bounded retries with jitter, and upstream quota protection.

If globally coordinated refresh becomes necessary, evaluate KV for a replicated snapshot versus a Durable Object for a single coordinator; do not select either without checking consistency, propagation, quotas, and charges. These are options, not verified designs in this investigation.

## Limits, cost, deployment, and secrets

From Cloudflare's [limits](https://github.com/cloudflare/cloudflare-docs/blob/e65ba8b1fa64a5dc7c5c42a96c455398945cdf5e/src/content/docs/workers/platform/limits.mdx) and [pricing](https://github.com/cloudflare/cloudflare-docs/blob/e65ba8b1fa64a5dc7c5c42a96c455398945cdf5e/src/content/docs/workers/platform/pricing.mdx) snapshots:

- Free: **100,000 requests/day**, **10 ms CPU/invocation**. Network waiting does not count as CPU, but schema decoding, JSON work, and initialization do. Do not assume Effect fits without measuring.
- Memory: **128 MB per isolate**, shared across concurrent invocations. Startup limit: **1 second**. Check compressed bundle limits and startup reporting during deployment.
- Paid: **$5/month minimum**, includes **10 million requests/month** and **30 million CPU-ms/month**; overages **$0.30/million requests** and **$0.02/million CPU-ms**. HTTP CPU defaults to 30 seconds and can be raised to 5 minutes. Storage and other products can add charges.
- Request-associated work can be canceled after response/disconnection; `waitUntil` extends execution by up to **30 seconds**, not indefinitely.
- One device polling every 30 seconds generates **2,880 requests/day**, about **86,400 per 30-day month**, excluding retries, development traffic, and abuse. Request allowance looks ample; CPU remains unmeasured.

Workers removes OS/reverse-proxy maintenance. Deploy a pinned Worker bundle with Wrangler or a version-compatible Alchemy setup; separate preview/production bindings and secret values. [Worker secrets](https://github.com/cloudflare/cloudflare-docs/blob/e65ba8b1fa64a5dc7c5c42a96c455398945cdf5e/src/content/docs/workers/configuration/secrets.mdx) are encrypted bindings suitable for upstream tokens and device authentication material. Local secret files must remain untracked; do not expect `process.env` configuration to automatically map Worker bindings.

The VPS may have approximately zero incremental hosting cost **if** already paid for and adequately provisioned; its actual price and capacity are unknown. It adds patching, monitoring, TLS renewal, deployment/restart, and incident responsibility. Proposed secret handling: restricted service credentials/environment files outside the repository and image, separate runtime user, minimal filesystem/network permissions. Neither option requires putting the upstream API key on the device.

## Vercel Hobby (free tier)

### Eligibility and actual free allowances

Vercel explicitly limits [Hobby](https://vercel.com/docs/plans/hobby) to **personal, noncommercial use**; [fair-use guidelines](https://vercel.com/docs/limits/fair-use-guidelines#commercial-usage) require Pro or Enterprise for commercial use. A personal departure display is a plausible fit, but a business deployment is not automatically eligible just because the endpoint is free to call.

Current official [Hobby](https://vercel.com/docs/plans/hobby), [function pricing](https://vercel.com/docs/functions/usage-and-pricing), [function limitations](https://vercel.com/docs/functions/limitations), and [fair-use](https://vercel.com/docs/limits/fair-use-guidelines) pages specify:

| Resource                             | Hobby allowance / limit                                   |
| ------------------------------------ | --------------------------------------------------------- |
| Plan price                           | $0, within plan restrictions and allowances               |
| Active CPU                           | 4 CPU-hours/month                                         |
| Provisioned memory usage             | 360 GB-hours/month                                        |
| Function invocations                 | 1,000,000/month                                           |
| Edge Requests                        | Up to 1,000,000/month; separate from function invocations |
| Fast Data Transfer                   | Up to 100 GB/month                                        |
| Function memory / CPU allocation     | 2 GB / 1 vCPU                                             |
| Function duration with Fluid Compute | 300 seconds default and maximum                           |
| Uncompressed Node function bundle    | 250 MB                                                    |
| Function request or response payload | 4.5 MB                                                    |
| Runtime log retention                | 1 hour                                                    |

These are not interchangeable budgets. [Fluid Compute accounting](https://vercel.com/docs/functions/usage-and-pricing#how-pricing-works) pauses active CPU billing while waiting on I/O, but provisioned memory remains metered while requests are in flight. Concurrent requests can share an instance; idle time after all requests finish is not charged. This differs from Workers' CPU-only compute pricing. Do not apply old legacy function-duration figures to a Fluid Compute project.

For one display polling every 30 seconds, **86,400 invocations per 30-day month** is about 8.6% of the invocation allowance. Illustratively, at **10 ms active CPU and 1 second total execution per request**, non-overlapping 2 GB invocations consume about **0.24 CPU-hours and 48 GB-hours/month**. At **10 seconds per request**, memory becomes approximately **480 GB-hours**, over the allowance, despite low request count. These are arithmetic scenarios, not measured Effect or upstream performance; concurrency, cold starts, retries, and other projects alter actual usage. A bounded upstream timeout matters even at tiny scale.

Hobby does not mean unlimited free operation: Vercel says that **in most cases exceeding a usage limit means waiting until 30 days have passed before using the feature again**. Treat exhaustion as an availability risk, not transparent paid overage. Inspect total account/team usage, including other apps, before allocating the full allowance to Beacon.

### Standalone Effect API: no Next.js requirement

Vercel's [Node.js runtime documentation](https://vercel.com/docs/functions/runtimes/node-js) explicitly supports standalone TypeScript files in `/api`, including `export default { fetch(request: Request) { ... } }` and named HTTP-method exports. A frontend or Next.js application is **not required**. [Node.js 24 is supported](https://vercel.com/docs/functions/runtimes/node-js/node-js-versions), matching Beacon's engine requirement; pin `24.x` for the deployment rather than relying on an open-ended engine range.

Proposed minimal integration: expose the shared rc.112 `HttpRouter.toWebHandler` through a Node.js `/api` function, supply the API groups and platform services described above, and ensure the deployed path matches the Effect route (including the `/api` prefix). For this JSON-only spike, the no-op-filesystem service bundle remains a candidate; real filesystem requirements need Node platform services. Node availability alone does not satisfy missing Effect layer requirements. Check catch-all routing/rewrites if the API grows beyond one endpoint.

The same Vercel documentation now also supports capturing a Node `server.ts` that calls `server.listen()` during startup. That makes the native Effect Node server adapter another plausible path, **but its asynchronous layer startup and server detection have not been tested here**. The Web handler is the smaller initial seam. A captured server still runs as a function, not as an always-on VPS daemon.

Vercel documents detecting `bun.lock` and using Bun for dependency installation. That does **not** make this proposed function a Bun runtime. Verify the exact Bun/package-manager build support and Beacon's prepare script in a preview deployment; keep Bun-specific server imports out of the Node function. No Alchemy integration is needed for this option.

**Verified:** Vercel supports the relevant Node/Web handler shapes and Node version, and Effect exposes the corresponding Web adapter. **Untested:** the exact rc.112 bundle, service wiring, cold-start lifecycle, deployed routing, and board-to-Vercel TLS connection.

### Refresh, caching, secrets, and deployment

- **Use device-driven requests, not Hobby Cron, for live departures.** [Cron limits](https://vercel.com/docs/cron-jobs/usage-and-pricing) allow 100 jobs/project but each schedule can run only **once per day**. More frequent expressions fail deployment. Execution can occur anywhere within the scheduled hour (for example, 01:00–01:59), so it is not a refresh ticker. Cron invocations consume function resources too. Do not multiply jobs to work around the daily restriction.
- **No immortal refresh fiber.** Fluid instances can pause after in-flight work completes. Keep refresh request-scoped, with explicit timeout and bounded retries. Warm process-local Effect caching can reduce upstream work, but cannot guarantee persistence, global deduplication, or refresh while no requests arrive. Concurrent invocations can share state; never put a device's identity in global mutable state. These recommendations follow the documented [instance lifecycle and concurrency](https://vercel.com/docs/functions/usage-and-pricing#how-pricing-works).
- **Start without CDN response caching.** Authenticate every call and return `Cache-Control: no-store`, retaining only an internal normalized-data cache. A future shared store is a separately costed dependency, not something proven included by the function allowance. Persistent last-known snapshots and cross-instance coordination need explicit storage. TTL should express freshness, not promise instance survival.
- **Keep secrets server-side.** Use separate production/preview environment values; Vercel's [sensitive environment variables](https://vercel.com/docs/environment-variables/sensitive-environment-variables) hide values after creation. Apply the same per-device bearer key, redaction, revocation, and pre-cache authentication policy as Workers/VPS. Do not expose upstream keys through frontend-prefixed environment variables.
- **Deploy only the API project**, through Git integration or the Vercel CLI, with its project root/build configured for this workspace and runtime pinned. Use a stable production HTTPS domain for the board, not an ephemeral preview URL. [Standard Deployment Protection](https://vercel.com/docs/deployment-protection#standard-protection) protects domains other than production domains; verify the chosen domain allows ordinary device requests. Vercel's interactive login protection is not a replacement for device authentication, and an HTML login response would break the JSON client.

**Assessment:** for your personal display, Vercel Hobby is worth shortlisting alongside Workers Free. It avoids VPS operations and Workers' 10 ms per-invocation CPU ceiling, but substitutes monthly CPU/memory budgets, noncommercial restrictions, and daily-only Cron. With request-driven refresh and a fast upstream, the illustrative usage fits comfortably; slow requests or quota exhaustion can change that. Prefer the VPS when an independent, continuously running refresh loop is a real requirement. Nothing here establishes that Vercel is already deployment-compatible or selects it permanently.

## Matrix Portal S3: what primary sources establish

Adafruit's [MatrixPortal S3 flight tracker example](https://github.com/adafruit/Adafruit_Learning_System_Guides/blob/e45576f18a6d6fc345c89be725dbb22bf6d647ea/Matrix_Portal/MatrixPortal_S3_Flight_Proximity_Tracker/code.py) uses:

- `wifi.radio.connect` with `os.getenv` Wi-Fi credentials;
- `socketpool.SocketPool(wifi.radio)` and `ssl.create_default_context()`;
- an HTTPS endpoint, API-key request header, and `response.json()`;
- an explicitly loaded CA certificate, demonstrating that root-chain compatibility cannot be assumed for every endpoint.

Thus HTTPS + JSON + header credentials is an established board/library usage pattern, **not a hardware test of Beacon or Cloudflare's certificate chain**. [Adafruit Requests](https://github.com/adafruit/Adafruit_CircuitPython_Requests/blob/82a656aa80797ae8c526b69061b9e75728d377c9/adafruit_requests.py) supports request headers, JSON decoding, response closure, and defaults to allowing redirects. For credentials, disable redirects (`allow_redirects=False`) and use the final HTTPS URL. Close responses; bound payload size and return only the few rows/fields the display needs. Available RAM while driving the matrix and long-running reconnect stability remain hardware measurements.

### Clock and TLS caveat

Current [CircuitPython mbedTLS configuration](https://github.com/adafruit/circuitpython/blob/b6ebf3d3d33819543b686d3bb79c49b0b54f6d90/lib/mbedtls_config/mbedtls_config.h) explicitly leaves `MBEDTLS_HAVE_TIME_DATE` off, says certificate `notBefore`/`notAfter` are not checked, and notes the Espressif configuration likewise does not set `CONFIG_MBEDTLS_HAVE_TIME_DATE`. **Do not claim that NTP synchronization enables certificate-expiry validation.** This is current source evidence, not a determination of the firmware installed on the user's board.

[Adafruit NTP](https://github.com/adafruit/Adafruit_CircuitPython_NTP/blob/20cb912e92a8edcb7a69e64f938b33937f55d475/adafruit_ntp.py) provides network time. Use UTC time for departure timestamps and monotonic time for poll/backoff intervals; plan for boot without network time. Ordinary NTP is not an authenticated security clock. Determine RTC initialization and drift on the pinned firmware rather than assuming time survives a power cycle.

Keep TLS verification enabled. Test trusted production chain, untrusted/self-signed chain, wrong hostname, expired and not-yet-valid certificates. Record which failures the actual firmware rejects; certificate-date omission is a security limitation even when a handshake succeeds. Pin the UF2/board build and Requests/dependency bundle, and repeat these tests on upgrades.

### Provisioning and public authentication

Proposed minimal protocol: a read-only public HTTPS endpoint with a **unique, random 256-bit bearer key per device**, generated off-device using a trusted CSPRNG. Send it only in `Authorization`, never a URL. No OAuth browser flow, device Tailscale client, or private-network reachability is assumed. A private-only VPS endpoint would require a separately designed network gateway; server-side Tailscale alone does not connect this board.

Provision Wi-Fi SSID/password, final API URL, and device key into `settings.toml` on CIRCUITPY over USB; Adafruit provides a [board settings example](https://github.com/adafruit/Adafruit_Learning_System_Guides/blob/e45576f18a6d6fc345c89be725dbb22bf6d647ea/Matrix_Portal/Matrix_Portal_S3_Message_Board/settings.toml). This is **plaintext provisioning, not secure credential storage**: physical/USB access can expose the key. Never commit the real file or print its contents. Keep the upstream key server-side.

Server policy proposed for all three hosts:

1. Authenticate **before** returning any cached data. Use constant-time verifier comparison; store secret material or a cryptographic token verifier securely.
2. Scope keys to the display's read endpoint. Support independent revocation and controlled rotation overlap; document USB recovery for a device that misses rotation.
3. Redact Authorization and secret-bearing errors at application, proxy, and telemetry layers. Avoid token-bearing redirects entirely.
4. Rate-limit failed authentication, per-device requests, and total upstream work. A static bearer key is replayable if stolen; it must not grant admin/write capabilities.
5. Use downstream `Cache-Control: no-store` initially. Keep any internal normalized-data cache separate, and test that CDN/proxy caching never bypasses authentication.

These are security recommendations, not implemented controls. Certificate-date verification limitations and physically extractable credentials must be acceptable for the intended low-privilege display use case.

## Decision gates / next work

- [ ] Build a minimal rc.112 JSON HttpApi with explicit platform layers. Typecheck and request-test successful response, schema failure, missing/wrong/revoked key, and upstream timeout.
- [ ] Bundle and deploy on Workers; measure cold/warm CPU, memory, and bundle/startup limits. Verify secrets, concurrent requests, cancellation, and no authenticated cache bypass. Alchemy requires separate version alignment if selected.
- [ ] Run the same API using the native Bun/Node adapter behind the VPS's real public HTTPS proxy; inventory resources and incremental cost.
- [ ] If shortlisting Vercel Hobby, confirm personal/noncommercial eligibility and available account allowances; deploy a standalone Node 24 API function with Fluid Compute. Verify build/package-manager support, routing, production-domain accessibility, secrets, cold/warm behavior, CPU/memory usage, upstream timeouts, and authentication before any cached response.
- [ ] Fetch each public URL from the real Matrix Portal S3 with pinned firmware/libraries; test TLS negative cases, JSON with display active, Wi-Fi loss, cold boot clock, reconnect/backoff, and rotation.
- [ ] Choose request-driven versus scheduled refresh using the required freshness and upstream quota, not hosting preference alone.

**Recommendation remains reversible:** Workers is attractive for a stateless, request-driven API if the spike clears CPU/TLS gates. Vercel Hobby is also attractive for a personal, noncommercial, request-driven API if measured CPU/memory usage fits its free allowances; do not rely on Hobby Cron for frequent refresh. The existing VPS is attractive for an always-on refresh process if its operational setup and spare capacity are confirmed. No ADR or hosting commitment is made here.
