#!/usr/bin/env bash
# regression: #2005 — sum owned operations and keep unassigned costs separate.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

cat > "$work/config.json" <<'JSON'
{
  "teams": {
    "credentials": ["issue_credential", "revoke_credential"],
    "verification": ["verify_claim"],
    "idle": ["get_slice"]
  }
}
JSON

cat > "$work/curl" <<'STUB'
#!/usr/bin/env bash
cat <<'JSON'
{
  "totalCalls": 16,
  "totalStroops": 1000,
  "operations": [
    {"name": "issue_credential", "calls": 5, "totalStroops": 350},
    {"name": "verify_claim", "calls": 3, "totalStroops": 300},
    {"name": "revoke_credential", "calls": 6, "totalStroops": 250},
    {"name": "unassigned", "calls": 2, "totalStroops": 100}
  ]
}
JSON
STUB
chmod +x "$work/curl"

PATH="$work:$PATH" bash "$root/scripts/cost_attribution.sh" \
  --config "$work/config.json" --output "$work/report.json" > "$work/summary"

jq -r '.attribution.teams | sort_by(.team)[] | [.team, .calls, .totalStroops] | @tsv' \
  "$work/report.json" > "$work/actual"
diff -u - "$work/actual" <<'EXPECTED'
credentials	11	600
idle	0	0
verification	3	300
EXPECTED

jq -e '
  (.attribution.teams | map(.calls) | add) + 2 == .raw.totalCalls and
  (.attribution.teams | map(.totalStroops) | add) + 100 == .raw.totalStroops
' "$work/report.json" > /dev/null
grep -Fq -- '- unassigned' "$work/summary"
