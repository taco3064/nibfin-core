#!/bin/sh
# Deploys the shared Nibfin Worker as it ships in one Nibfin image: the bundle and
# config in /opt/nibfin/worker of that image digest, unchanged, to the environment
# staging, production or preview of the config. The Owner's release flow calls it with the
# digest it verified, so the released Worker is the one in the verified image.
# The Cloudflare account and token come from CLOUDFLARE_ACCOUNT_ID and
# CLOUDFLARE_API_TOKEN, which only wrangler reads; wrangler is the repository's own
# (npm ci). It needs docker and node. Everything is written under .wrangler/ and removed.
# Usage: deploy-worker.sh <staging|production|preview> <image>@sha256:<64 hex>
set -eu

usage="usage: deploy-worker.sh <staging|production|preview> <image>@sha256:<64 hex>"

fail() {
  echo "deploy-worker: $*" >&2
  exit 1
}

[ "$#" -eq 2 ] || fail "$usage"
target="$1"
image="$2"
case "$target" in
  staging | production | preview) ;;
  *) fail "$usage" ;;
esac
# One line only, as grep matches line by line; no leading "-", which docker would read
# as an option.
[ "$(printf '%s' "$image" | wc -l)" -eq 0 ] &&
  printf '%s' "$image" | grep -Eqx '[A-Za-z0-9][^@[:space:]]*@sha256:[0-9a-f]{64}' ||
  fail "$usage"
[ -n "${CLOUDFLARE_API_TOKEN:-}" ] || fail "CLOUDFLARE_API_TOKEN is not set"
[ -n "${CLOUDFLARE_ACCOUNT_ID:-}" ] || fail "CLOUDFLARE_ACCOUNT_ID is not set"
command -v docker > /dev/null || fail "docker is not installed"

root=$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd)
wrangler="$root/node_modules/.bin/wrangler"
[ -x "$wrangler" ] || fail "the repository's wrangler is missing; run npm ci first"

work=""
container=""
cleanup() {
  if [ -n "$container" ]; then
    docker rm "$container" > /dev/null || echo "deploy-worker: kept $container" >&2
  fi
  if [ -n "$work" ]; then
    rm -rf "$work"
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' HUP TERM

mkdir -p "$root/.wrangler"
work=$(mktemp -d "$root/.wrangler/deploy.XXXXXX")

# A created container is never started; it only gives access to the image's files.
container=$(docker create "$image")
docker cp "$container:/opt/nibfin/worker" "$work/worker"

# The bundle answers the commit built into it on /live, so it is deployed only when
# that commit, build.json and the image's revision label are one and the same.
revision=$(docker image inspect \
  --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$image")
printf '%s' "$revision" | grep -Eqx '[0-9a-f]{40}' ||
  fail "the image has no commit in org.opencontainers.image.revision"
build=$(node -p 'require(process.argv[1]).build' "$work/worker/build.json")
[ "$build" = "$revision" ] ||
  fail "build.json is of commit $build, but the image is of $revision"
grep -qF "\"$revision\"" "$work/worker/index.js" ||
  fail "the bundle was not built from the image's commit $revision"

# The config comes from the same image, so the Durable Object class and migration match
# the bundle. XDG_CONFIG_HOME keeps wrangler's own files and logs in the work directory.
XDG_CONFIG_HOME="$work/config" WRANGLER_SEND_METRICS=false "$wrangler" deploy \
  --config "$work/worker/wrangler.jsonc" --env "$target" --no-bundle

echo "deploy-worker: deployed to $target from $image, commit $revision"
