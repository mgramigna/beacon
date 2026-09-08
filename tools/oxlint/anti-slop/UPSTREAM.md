# Anti-slop provenance

## Source and recoverable baseline

- Source repository: https://github.com/dmmulroy/anti-slop
- Installed from `.agents/skills/install-anti-slop/assets/anti-slop`, using the bundled installer. This is the available bundle, not a verified latest upstream release.
- Exact upstream commit: unknown; the skill lock does not establish a source revision for these bytes.
- Pristine source snapshot: `tools/oxlint/upstream/anti-slop-bundled.tar.gz` (repository-root-relative). Extract into a temporary directory with `tar -xzf`; its `anti-slop/` directory is the recoverable installation baseline.
- Snapshot SHA-256: `bffced477dc80456d0468e18e68b0df5496e95745c0debd37de65d576599f468`.
- Installed entry points: `tools/oxlint/anti-slop/index.ts` and `tools/oxlint/anti-slop/effect/index.ts`.
- Plugin source is byte-for-byte identical to the bundle. Local additions: this provenance record and `INSTALL-LINT.txt`.

## Configuration

`.oxlintrc.json` enables all 17 generic rules, native `oxc/no-accumulating-spread`, and `anti-slop-effect/no-service-constructor-imports` at error severity. Effect is a direct root dependency. The Effect rule covers relative project imports, not package-alias imports.

`@oxlint/plugins` is pinned to `1.62.0`, matching the existing Oxlint version. No other dependency versions changed. Lint and format configuration exclude agent-tooling directories and the vendored plugin, preserving pristine source formatting. No pre-existing lint or format configuration was present.

## Verification

- `bun run fmt:check`: passed.
- `bun run typecheck`: passed (project scope).
- `bun run test`: passed, 301 tests in 10 files; these are application tests, not an upstream plugin test suite.
- `bun run lint`: plugins loaded successfully; 50 errors in existing application source/tests, 0 warnings. Complete diagnostics are retained in `INSTALL-LINT.txt`. Application cleanup was not part of this installation; no rules were weakened or findings suppressed.
- Bundle/source comparison: identical, apart from the two local records above.

Pre-existing modifications to `skills-lock.json` and the untracked installer skill were left untouched.
