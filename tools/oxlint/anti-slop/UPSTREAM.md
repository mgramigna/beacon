# Anti-slop provenance

## Current source and recoverable baseline

- Source repository: https://github.com/dmmulroy/anti-slop
- Incoming commit: `c44ef22ca116d0ba62a3ff663a0bd13a3f3fa40b`, resolved from upstream HEAD during this update.
- Production files came from `skills/install-anti-slop/assets/anti-slop` at that commit; they match canonical `src/` implementation files. Tests came from canonical `src/`.
- Current pristine production snapshot: `tools/oxlint/upstream/anti-slop-c44ef22.tar.gz` (repository-root-relative). Extract with `tar -xzf`; `anti-slop/` is the recoverable production baseline.
- Snapshot SHA-256: `4fe2704ca076cc7eb22f5d2f2a05e2dfdb431712971ba7f0dc034aba776d2e4e`.
- Installed entry points: `tools/oxlint/anti-slop/index.ts` and `tools/oxlint/anti-slop/effect/index.ts`.
- Production source is byte-for-byte identical to the incoming bundle, including the vendored ESLint Stylistic engine, license, and its own provenance.

## Merge and intentional local policy

The three-way comparison used the retained original snapshot, local installation, and incoming bundle. Local production source matched the original snapshot exactly; the existing local additions were this record and `INSTALL-LINT.txt`. Both records were preserved (this record updated). No source conflicts, deletions, or unexplained differences remain.

Adopted upstream changes:

- `require-readable-spacing`, including its vendored padding-line engine and whitespace-only fixes.
- Shared scope-resolution extraction used by existing rules, with no intended behavior change.
- Four new Effect rules and their helpers/exports: `no-manual-effect-error-tag`, `no-manual-tag-comparison`, `no-manual-tagged-construction`, and `prefer-effect-match`.
- All 24 canonical test files, retained locally so vendored rules can be verified independently of application tests. The CLI test intentionally invokes the repository's installed Oxlint binary instead of upstream's `pnpm exec`; this is the only test-source deviation.

`.oxlintrc.json` adds only `anti-slop/require-readable-spacing` at error severity. Existing rules, severities, plugin paths, ignores, and Effect opt-in are unchanged. The four new Effect rules are exported but **not enabled**; enabling them requires a separate policy decision, not an unresolved source merge.

No package or lockfile changes. `oxlint` and `@oxlint/plugins` remain pinned together at `1.62.0`. Upstream develops against `1.78.0`; runtime tests passed on the installed pair, so this update did not upgrade dependencies.

## Verification

- All 23 RuleTester files passed against installed Oxlint, including existing-rule regressions and new-rule cases. Run from the repository root: `for file in tools/oxlint/anti-slop/rules/*.test.ts tools/oxlint/anti-slop/effect/rules/*.test.ts; do node "$file" || exit; done` (also runs the CLI test).
- CLI integration test passed: multiple-file rejection, comment attachment, exact fixes, clean re-lint, and repeated-fix stability.
- `bun run fmt:check`: passed.
- `bun run typecheck`: passed (application/project scope).
- `bun run test`: passed, 335 tests in 12 files.
- Initial `bun run lint`: 1,074 errors, all `anti-slop/require-readable-spacing`, 0 warnings. The user subsequently ran lint autofix; the resulting changes in 27 application files were verified to add only blank lines. Final `bun run lint`: passed, 0 errors and 0 warnings. Formatting, project typecheck, all 335 application tests, and all plugin tests also passed after the spacing fixes. Initial diagnostics are in `/tmp/beacon-anti-slop.lYf6MD/lint.txt` (temporary, not a durable repository record).
- Additional standalone vendored-source/test typecheck: two existing TS2339 diagnostics, in `rules/no-widen-then-assert.ts:285` (`typeAnnotation` on `never`) and `shared/function-parameters.ts:45` (`start` on `never`). The identical errors reproduce against the original pristine baseline with the installed dependencies/compiler; they are not introduced by this update. Vendored files remain excluded from the application typecheck. Command: `./node_modules/.bin/tsc --ignoreConfig --noEmit --target esnext --module nodenext --allowImportingTsExtensions --skipLibCheck tools/oxlint/anti-slop/index.ts tools/oxlint/anti-slop/effect/index.ts tools/oxlint/anti-slop/rules/*.test.ts tools/oxlint/anti-slop/effect/rules/*.test.ts`.

## Previous installation and recovery

The previous baseline remains available at `tools/oxlint/upstream/anti-slop-bundled.tar.gz`, SHA-256 `bffced477dc80456d0468e18e68b0df5496e95745c0debd37de65d576599f468`. Its exact upstream commit is unknown; it was installed from the local skill bundle. Historical installation diagnostics remain in `INSTALL-LINT.txt`.

Pre-update backup (plugin, snapshots, lint configuration, manifest, lockfile, and clean Git status): `/tmp/beacon-anti-slop.lYf6MD/backup`. Keep until the update is accepted. The installed skill and `skills-lock.json` were not changed.
