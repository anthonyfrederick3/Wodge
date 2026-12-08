#!/usr/bin/env bash
# npm-audit gate with a documented allowlist.
#
# Fails on ANY moderate/high/critical advisory in a SHIPPED (production) dependency
# that is NOT explicitly allowlisted below. This is stricter than a bare
# `npm audit --audit-level=high` (it also catches moderates), while letting a small,
# reviewed set of unfixable transitive advisories through. The allowlist MIRRORS
# osv-scanner.toml — keep both in sync when the dependency tree changes.
set -euo pipefail

# No allowlisted advisories. The Excalidraw-transitive lodash-es / nanoid CVEs
# (formerly GHSA-r5fr/f23m/xxjr for lodash-es, GHSA-28wg/2v37/mwcw for nanoid) are
# now FIXED, not merely accepted: the `overrides` block in package.json pins the
# patched leaf versions (nanoid 3.3.18, lodash-es 4.18.1), so `npm audit` reports
# zero. Add an id here (with a reason) only for a genuinely unfixable transitive
# advisory, and mirror it in osv-scanner.toml.
ALLOW=""

report="$(npm audit --omit=dev --json || true)"
found="$(printf '%s' "$report" | jq -r '
  .vulnerabilities[]?.via[]? | select(type == "object")
  | select(.severity == "moderate" or .severity == "high" or .severity == "critical")
  | .url | sub(".*/"; "")' | sort -u)"

fail=0
allow=" $(echo $ALLOW) "   # collapse the multi-line list to single-space-separated
for id in $found; do
  case "$allow" in
    *" $id "*) : ;;
    *) echo "::error::Un-allowlisted npm advisory: $id — fix it, or add it to scripts/audit-allowlist.sh AND osv-scanner.toml with a reason"; fail=1 ;;
  esac
done

[ "$fail" -eq 0 ] || exit 1
echo "npm audit gate OK — $(printf '%s\n' $found | grep -c . ) advisory(ies) remain, all allowlisted."
