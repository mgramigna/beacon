## Agent skills

### Commands

- Run tests with `bun run test`. Do not run `bun test`; it bypasses the root Vitest project config.
- Root verification commands: `bun run fmt:check`, `bun run lint`, `bun run typecheck`, `bun run test`.
- After code changes, run lint in addition to formatting/typechecking; at minimum run `bun run lint` before handing off unless the user explicitly asks to skip verification.

### Issue tracker

Issues and specs live in GitHub Issues, managed with the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Uses the default canonical triage labels. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context domain documentation uses root `CONTEXT.md` and `docs/adr/`. See `docs/agents/domain.md`.
