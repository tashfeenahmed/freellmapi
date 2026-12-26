#!/usr/bin/env bash
# Run a cargo command and surface its diagnostics as one GitHub annotation.
#
# Why this exists: Actions job logs are stored on a blob host that is not
# reachable from every environment that needs to read them. Check-run
# annotations, by contrast, are served from api.github.com, so the diagnostics
# can be read programmatically.
#
# Two constraints shape the output:
#   * GitHub caps a job at 10 annotations, so everything goes into ONE
#     multi-line annotation rather than one per diagnostic.
#   * A clean `cargo check` prints hundreds of "Downloading ..." lines, which
#     would push the actual compiler errors past the annotation size limit.
#     Only diagnostic blocks are emitted.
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
  if [ "$label" = "rustfmt" ]; then
    # rustfmt reports a diff rather than an error line, and the diff is compact
    # enough to emit whole.
    diagnostics=$(cat "$out_file")
  else
    # Each compiler diagnostic is the "error[...]:"/"warning:" line followed by
    # the "--> path:line:col" locator and the offending source line.
    diagnostics=$(awk '
      /^(error|warning)(\[|:)/ { print; n = 4; next }
      /^test .* FAILED/        { print; next }
      /^failures:/             { print; n = 80; next }
      /^test result:/          { print; next }
      /^thread .* panicked/    { print; n = 6; next }
      n > 0                    { print; n--; next }
    ' "$out_file")
  fi

  # Fall back to the tail if nothing matched (OOM, toolchain failure, ...).
  if [ -z "$diagnostics" ]; then
    diagnostics=$(tail -n 60 "$out_file")
  fi

  if [ "${#diagnostics}" -gt "$max_bytes" ]; then
    diagnostics="${diagnostics:0:$max_bytes}
... [truncated: diagnostics exceeded ${max_bytes} bytes] ..."
  fi

  # Workflow commands need %, CR and LF escaped, or the message is cut short.
  esc="${diagnostics//'%'/'%25'}"
  esc="${esc//$'\r'/'%0D'}"
  esc="${esc//$'\n'/'%0A'}"
  printf '::error title=%s exit=%s::%s\n' "$label" "$status" "$esc"
fi

rm -f "$out_file"
exit "$status"
