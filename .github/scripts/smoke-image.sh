#!/bin/sh
# Smoke-checks a built Nibfin image: every tool runs as the non-root uid 1000,
# the system libraries and fonts for Playwright's Chromium are present, and the
# workflow template ships in the image (nibfin render-workflows renders it),
# the Nibfin Worker bundle ships with its config, its build commit and the wrangler
# package.json pins, and nibfin-host has its podman client and its nibfin host command.
# Usage: smoke-image.sh <image>
set -eu

image="$1"

docker run --rm "$image" sh -euc '
  echo "uid=$(id -u) gid=$(id -g)"
  test "$(id -u)" -eq 1000
  for tool in nibfin codex claude rulesync gh git uv wrangler podman; do
    version=$("$tool" --version)
    echo "$tool: $version"
  done
  for package in libnss3 libgbm1 libxkbcommon0 fonts-liberation fonts-noto-color-emoji; do
    dpkg-query -W -f "\${Package}: \${Status}\n" "$package" | grep " installed$"
  done
  pinned=$(node -p "require(\"/opt/nibfin/package.json\").devDependencies.wrangler")
  wrangler --version | grep -F "$pinned" > /dev/null
  test -s /opt/nibfin/worker/index.js
  grep -F "\"main\": \"index.js\"" /opt/nibfin/worker/wrangler.jsonc > /dev/null
  build=$(node -p "require(\"/opt/nibfin/worker/build.json\").build")
  printf "%s" "$build" | grep -Eqx "[0-9a-f]{40}"
  grep -F "\"$build\"" /opt/nibfin/worker/index.js > /dev/null
  echo "worker: bundle, config and build $build present, wrangler $pinned"
  nibfin render-workflows | grep -F "command: repository-dispatch" > /dev/null
  echo "render-workflows: rendered the e2e notify workflow"
  nibfin host --help | grep -F "nibfin host run" > /dev/null
  echo "host: nibfin host is present"
'
