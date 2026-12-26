#!/usr/bin/env bash
# Run a cargo command and surface its output as a single GitHub annotation.
#
# Why this exists: Actions job logs are stored on a blob host that is not
# reachable from every environment that needs to read them. Check-run
# annotations, by contrast, are served from api.github.com, so the diagnostics
# can be read programmatically.
#
# GitHub caps a job at 10 annotations, so the output is emitted as ONE
# multi-line annotation rather than one per line; anything longer than a line
# per diagnostic would be silently dropped.
#
# Usage: rust-diagnostics.sh <label> <command> [args...]
set -uo pipefail

label="$1"
shift

# Keep the whole message comfortably under the annotation size limit.
max_bytes=60000

out_file="$(mktemp)"
"$@" >"$out_file" 2>&1
status=$?

# Always print the full output for humans reading the log.
cat "$out_file"

if [ "$status" -ne 0 ]; then
  body=$(cat "$out_file")
  if [ "${#body}" -gt "$max_bytes" ]; then
    body="${body:0:$max_bytes}
... [truncated: output exceeded ${max_bytes} bytes] ..."
  fi

  # Workflow commands need %, CR and LF escaped, or the message is cut short.
  esc="${body//'%'/'%25'}"
  esc="${esc//$'\r'/'%0D'}"
  esc="${esc//$'\n'/'%0A'}"
  printf '::error title=%s exit=%s::%s\n' "$label" "$status" "$esc"
fi

rm -f "$out_file"
exit "$status"
