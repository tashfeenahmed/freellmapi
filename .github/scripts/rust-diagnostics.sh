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
  # rustfmt reports a diff rather than an error line, so emit it whole.
  if [ "$label" = "rustfmt" ]; then
    diagnostics=$(cat "$out_file")
  else
    # One annotation per diagnostic: the error/warning line plus the two lines
    # that follow it, which is where "--> path:line:col" lives.
    diagnostics=$(awk '
      /^(error|warning)(\[|:)/ { print; for (i = 0; i < 2; i++) { if ((getline line) > 0) print line } ; next }
      /^test .* FAILED/        { print; next }
      /^failures:/             { print; next }
    ' "$out_file")
  fi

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
