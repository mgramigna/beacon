---
name: deploy-board
description: Deploy the Beacon board application over USB. Use when the user asks to deploy to the board or update the board's application from this repository.
---

# Deploy the board

Deploy the current working tree in one pass using `device/deploy.sh`. Resolve the
repository root from this skill's directory (`../../..`); run commands there.
The user's deployment request authorizes normal application boot and its
production API requests. This skill updates application files, not CircuitPython
UF2, library versions, settings, or wiring.

## 1. Preflight

Read `device/README.md` and `device/diagnostics.md` for current deployment and
acceptance requirements. Record `git rev-parse --short HEAD` and
`git status --short -- device` so the handoff identifies the deployed revision
and any uncommitted device changes. Deploy those files as-is; source updates,
commits, and pushes are separate requests.

Locate the board volume on **the agent's host**:

- Prefer a user-supplied path or `CIRCUITPY_VOLUME`.
- Otherwise check `/Volumes/CIRCUITPY` on macOS or mounted `CIRCUITPY` volumes
  under `/media` and `/run/media` on Linux.
- Require exactly one candidate with `boot_out.txt`, a writable directory, and
  an existing `settings.toml`. Check settings existence only; keep credentials
  off-screen. Check `boot_out.txt` against the README's pinned board/runtime;
  a mismatch requires a separate firmware decision before deployment. Let the
  deployment script perform its capacity/staging checks.

**Done:** one reachable volume is selected and existing settings are present.
If missing, ambiguous, or inaccessible, stop before mutation and ask only for
what is missing. On an SSH VM without the USB volume, explain that this skill
must run with an agent on the computer connected to the board; an SSH session
alone does not expose that computer's USB device. Use a remote deployment host
only if the user explicitly supplies and authorizes it. Missing settings are a
separate provisioning task.

## 2. Check and deploy

Run these sequentially, stopping on any failure:

```sh
python3 device/check.py
CIRCUITPY_VOLUME="$volume" device/deploy.sh
```

Set `volume` to the selected mount. Use the script's manifest, staging, rollback,
and settings-preservation behavior rather than manually copying files. A stale
workspace or rollback is a stop condition: report it without deleting evidence
or retrying blindly.

After `DEPLOY COMPLETE`, verify the deployed manifest against local source:

```sh
CIRCUITPY_VOLUME="$volume" python3 - <<'PY'
import os
from pathlib import Path

source = Path('device').resolve()
board = Path(os.environ['CIRCUITPY_VOLUME']).resolve()
names = (board / '.beacon-manifest').read_text().splitlines()
if not names:
    raise SystemExit('VERIFY FAILED: empty manifest')
for name in names:
    relative = Path(name)
    if relative.is_absolute() or '..' in relative.parts:
        raise SystemExit('VERIFY FAILED: invalid manifest path')
    if (source / relative).read_bytes() != (board / relative).read_bytes():
        raise SystemExit('VERIFY FAILED: ' + name)
print('DEPLOY VERIFIED:', len(names), 'manifest files match source')
PY
```

**Done:** the device check passes, deployment completes, and all manifested
files match source. A verification failure is not a successful deployment.

## 3. Acceptance and handoff

If an existing noninteractive serial tool can reach this board, observe a bounded
90-second window without stopping the application or changing files. Require
`BEACON_FETCH ACCEPTED` and `BEACON_DIAGNOSTICS version 1 storage ready`. Keep
only `BEACON_*` diagnostic lines; report rejected fetches or other storage states
without exposing credentials. Runtime acceptance is separate from file-copy
verification. If serial access is unavailable, finish with **deployed; runtime
unverified**, not a claim that the board is healthy.

Report the revision/dirty state, volume, check result, manifest verification,
and observed acceptance (or its absence). Ask the owner to confirm that Green B,
Bus 65, and weather rotate normally. Remind them to safely eject CIRCUITPY after
the reload before disconnecting USB, keeping the existing power/wiring setup.
For later failure retrieval, point to `device/diagnostics.md` rather than
repeating its runbook. Deploying does not diagnose or resolve the two-day failure.
