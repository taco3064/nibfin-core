#!/bin/sh
# Smoke-checks a built Nibfin image: every tool runs as the non-root uid 1000,
# the system libraries and fonts for Playwright's Chromium are present,
# the Nibfin Worker bundle ships with its config and build commit but without a wrangler
# command (only the Owner's release flow deploys the Worker), and nibfin-host has its
# podman client and its nibfin host command. A job container's init program reaps orphans
# and passes on its command's exit code.
# Usage: smoke-image.sh <image>
set -eu

image="$1"

docker run --rm "$image" sh -euc '
  echo "uid=$(id -u) gid=$(id -g)"
  test "$(id -u)" -eq 1000
  for tool in nibfin claude rulesync gh git uv podman; do
    version=$("$tool" --version)
    echo "$tool: $version"
  done
  for package in libnss3 libgbm1 libxkbcommon0 fonts-liberation fonts-noto-color-emoji; do
    dpkg-query -W -f "\${Package}: \${Status}\n" "$package" | grep " installed$"
  done
  if command -v wrangler; then
    echo "wrangler must not be in the image" >&2
    exit 1
  fi
  test -s /opt/nibfin/worker/index.js
  grep -F "\"main\": \"index.js\"" /opt/nibfin/worker/wrangler.jsonc > /dev/null
  build=$(node -p "require(\"/opt/nibfin/worker/build.json\").build")
  printf "%s" "$build" | grep -Eqx "[0-9a-f]{40}"
  grep -F "\"$build\"" /opt/nibfin/worker/index.js > /dev/null
  echo "worker: bundle, config and build $build present, no wrangler"
  nibfin host --help | grep -F "nibfin host run" > /dev/null
  echo "host: nibfin host is present"
'

# A job container starts as nibfin-host starts it, with the init program as PID 1 in
# front of the entrypoint script. Docker's --entrypoint takes one program, so the rest
# goes in as arguments.
job() {
  docker run --rm --entrypoint /usr/bin/tini-static "$image" \
    -- /usr/local/bin/docker-entrypoint.sh "$@"
}

# The command substitution leaves a short sleep behind as an orphan, which must be reaped
# once it exits instead of staying in /proc as a zombie.
job sh -euc '
  orphan=$(sleep 1 >/dev/null 2>&1 & echo $!)
  test -e "/proc/$orphan"
  tries=0
  while [ -e "/proc/$orphan" ]; do
    tries=$((tries + 1))
    if [ "$tries" -gt 100 ]; then
      echo "orphan $orphan was not reaped:" >&2
      grep "^State:" "/proc/$orphan/status" >&2
      exit 1
    fi
    sleep 0.1
  done
  echo "init: orphan $orphan was reaped"
'
status=0
job sh -c "exit 7" || status=$?
if [ "$status" -ne 7 ]; then
  echo "the container exited $status, not with the 7 of its command" >&2
  exit 1
fi
echo "init: the exit code of the command is passed on"
