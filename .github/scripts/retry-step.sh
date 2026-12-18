#!/bin/sh
# Runs one image build step under a time limit and tries it again when it fails, so a
# stalled or broken download cannot hold the build for hours.
# Usage: retry-step.sh <limit in seconds> <step name> <command> [args...]
# Makes up to 4 attempts, waiting 1, 2 and 4 s between them. The command finds the
# attempt's number (1 to 4) in ATTEMPT, so it can clean up before a retry. An attempt
# still running at the limit is ended with KILL, which reaches its whole process group:
# TERM can be ignored, and `timeout` stops waiting once the main command has exited,
# which would leave children that ignore TERM running.
set -eu

limit=$1
step=$2
shift 2

attempt=1
pause=1
while :; do
  started=$(date +%s)
  status=0
  ATTEMPT=$attempt timeout -s KILL "$limit" "$@" || status=$?
  [ "$status" -ne 0 ] || exit 0
  # 137 is what any command ended by KILL gives; only one that also used up the limit
  # timed out.
  if [ "$status" -eq 137 ] && [ "$(($(date +%s) - started))" -ge "$limit" ]; then
    result="timed out after $limit s"
  else
    result="exited with code $status"
  fi
  [ "$attempt" -lt 4 ] || break
  echo "$step: attempt $attempt of 4 $result; trying again in $pause s" >&2
  sleep "$pause"
  attempt=$((attempt + 1))
  pause=$((pause * 2))
done

echo "$step failed after 4 attempts: the last attempt $result" >&2
exit 1
