#!/usr/bin/env bash
# Run a cargo command and surface its diagnostics as GitHub annotations.
#
# Why this exists: Actions job logs are stored on a blob host that is not
# reachable from every environment that needs to read them. Check-run
# annotations, by contrast, are served from api.github.com. Emitting the
# compiler text as `::error::` workflow commands therefore makes the failure
# readable programmatically instead of only by a human opening the log.
#
# Usage: rust-diagnostics.sh <label> <command> [args...]
set -uo pipefail

label="$1"
shift

out_file="$(mktemp)"
"$@" >"$out_file" 2>&1
status=$?

# Always print the full output for humans reading the log.
cat "$out_file"

if [ "$status" -ne 0 ]; then
  # One annotation per diagnostic: the error/warning line plus the following
  # "--> path:line:col" line that locates it. rustfmt failures are reported as
  # "Diff in <file> at line N:".
  diagnostics=$(awk '
    /^(error|warning)(\[|:)/ { print; if ((getline line) > 0) print line; next }
    /^Diff in /               { print; if ((getline line) > 0) print line; next }
    /^test .* FAILED/         { print; next }
    /^failures:/              { print; next }
  ' "$out_file")

  # Fall back to the tail of the output if nothing matched (panic, OOM, ...).
  if [ -z "$diagnostics" ]; then
    diagnostics=$(tail -n 40 "$out_file")
  fi

  printf '%s\n' "$diagnostics" | while IFS= read -r line; do
    esc="${line//'%'/'%25'}"
    esc="${esc//$'\r'/'%0D'}"
    esc="${esc//$'\n'/'%0A'}"
    printf '::error title=%s::%s\n' "$label" "$esc"
  done
fi

rm -f "$out_file"
exit "$status"
