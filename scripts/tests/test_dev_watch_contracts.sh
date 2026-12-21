#!/usr/bin/env bash
# regression: #2006 — dry-run the watcher without compiling or polling.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
bin="$(mktemp -d)"
trap 'rm -rf "$bin"' EXIT

# Force the cargo-watch path even on machines without the plugin. Record
# each argument separately so a split -x command cannot pass the comparison.
cat > "$bin/cargo" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$@" > "$RECORD"
STUB
chmod +x "$bin/cargo"
ln -s cargo "$bin/cargo-watch"
export PATH="$bin:$PATH" RECORD="$bin/args"

dry_run() {
  local expected="$1"
  rm -f "$RECORD"
  timeout 5 bash "$root/scripts/dev-watch-contracts.sh"
  diff -u <(printf '%s\n' watch -w contracts -x "$expected") \
    <(sed 's/[[:space:]]\+/ /g; s/ $//' "$RECORD")
}

unset CONTRACT_PACKAGES WATCH_PROFILE
dry_run 'build --target wasm32-unknown-unknown -p quorum_proof'

export WATCH_PROFILE=release CONTRACT_PACKAGES='quorum_proof sbt_registry'
dry_run 'build --target wasm32-unknown-unknown --release -p quorum_proof -p sbt_registry'
