#!/usr/bin/env bash
set -euo pipefail

# Transactional, manifest-scoped deployment to a CircuitPython USB volume.
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
VOLUME=${CIRCUITPY_VOLUME:-/Volumes/CIRCUITPY}
MANIFEST=.beacon-manifest
OWNED=(
  beacon_app.py
  beacon_network.py
  beacon_diagnostics.py
  code.py
  certs/gts-root-r1.pem
  lib/BUNDLE.txt
  lib/adafruit_connection_manager.mpy
  lib/adafruit_requests.mpy
  lib/adafruit_ticks.mpy
)

fail() { printf 'DEPLOY REFUSED: %s\n' "$*" >&2; exit 1; }
[[ -d "$VOLUME" && -f "$VOLUME/boot_out.txt" ]] || fail "CircuitPython volume not found at $VOLUME"
[[ -w "$VOLUME" ]] || fail "CircuitPython volume is not writable"
for relative in "${OWNED[@]}"; do
  [[ -f "$SCRIPT_DIR/$relative" ]] || fail "missing deployment source: $relative"
done

required=65536
for relative in "${OWNED[@]}"; do
  size=$(wc -c < "$SCRIPT_DIR/$relative")
  required=$((required + size))
  if [[ -f "$VOLUME/$relative" ]]; then
    size=$(wc -c < "$VOLUME/$relative")
    required=$((required + size))
  fi
done
if [[ ! -e "$VOLUME/settings.toml" && -f "$SCRIPT_DIR/settings.toml" ]]; then
  size=$(wc -c < "$SCRIPT_DIR/settings.toml")
  required=$((required + size))
fi
available_kb=$(df -Pk "$VOLUME" | awk 'NR==2 {print $4}')
[[ "$available_kb" =~ ^[0-9]+$ ]] || fail "could not determine available capacity"
available=$((available_kb * 1024))
(( available >= required )) || fail "insufficient capacity (need ${required} bytes, have ${available} bytes)"

stage="$VOLUME/.beacon-stage"
backup="$VOLUME/.beacon-backup"
[[ ! -e "$stage" && ! -e "$backup" && ! -e "$VOLUME/.beacon-settings.tmp" ]] || fail "stale Beacon deployment workspace exists; remove it after inspecting the volume"
rollback=false
cleanup() {
  status=$?
  if [[ "$rollback" == true && -d "$backup" ]]; then
    for relative in "${OWNED[@]}" "$MANIFEST"; do
      rm -f "$VOLUME/$relative"
      if [[ -f "$backup/$relative" ]]; then
        mkdir -p "$(dirname "$VOLUME/$relative")"
        mv "$backup/$relative" "$VOLUME/$relative"
      fi
    done
    printf 'DEPLOY ROLLED BACK after a write failure; previous Beacon files were restored.\n' >&2
  fi
  rm -f "$VOLUME/.beacon-settings.tmp"
  rm -rf "$stage" "$backup"
  exit "$status"
}
trap cleanup EXIT INT TERM

mkdir "$stage" "$backup"
for relative in "${OWNED[@]}"; do
  mkdir -p "$(dirname "$stage/$relative")"
  cp "$SCRIPT_DIR/$relative" "$stage/$relative"
done
printf '%s\n' "${OWNED[@]}" > "$stage/$MANIFEST"

# Back up only Beacon-owned paths before replacing them. Copying first leaves the
# live deployment intact if backup creation is interrupted.
for relative in "${OWNED[@]}" "$MANIFEST"; do
  if [[ -f "$VOLUME/$relative" ]]; then
    mkdir -p "$(dirname "$backup/$relative")"
    cp "$VOLUME/$relative" "$backup/$relative"
  fi
done
rollback=true
for relative in "${OWNED[@]}" "$MANIFEST"; do
  mkdir -p "$(dirname "$VOLUME/$relative")"
  rm -f "$VOLUME/$relative"
  mv "$stage/$relative" "$VOLUME/$relative"
done

# Settings are intentionally outside the owned manifest and are never replaced.
if [[ ! -e "$VOLUME/settings.toml" && -f "$SCRIPT_DIR/settings.toml" ]]; then
  cp "$SCRIPT_DIR/settings.toml" "$VOLUME/.beacon-settings.tmp"
  mv "$VOLUME/.beacon-settings.tmp" "$VOLUME/settings.toml"
  printf 'DEPLOY settings copied because device settings were absent.\n'
elif [[ -e "$VOLUME/settings.toml" ]]; then
  printf 'DEPLOY existing device settings preserved.\n'
else
  printf 'DEPLOY no local settings found; device settings remain absent.\n'
fi

rollback=false
rm -rf "$backup" "$stage"
trap - EXIT INT TERM
sync
printf 'DEPLOY COMPLETE: all Beacon writes finished.\n'
printf 'Wait for the board reload, then safely eject CIRCUITPY before disconnecting USB.\n'
