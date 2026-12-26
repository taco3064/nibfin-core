#!/bin/sh
# Container test of the protection of the Claude login: runs the built image's real
# Claude Code and Core's own commands with a fake login and a fake API, with a job
# container's arguments (login-guard-test.mjs and core-commands-test.mjs hold the cases). Docker's default profile blocks the user
# namespaces the protection needs, so the image is loaded into rootless Podman.
# Usage: login-guard-test.sh <image in Docker>
set -eu

image="$1"
if ! command -v podman > /dev/null; then
  sudo apt-get update
  sudo apt-get install -y podman
fi

scripts=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
# Files a container wrote belong to its user namespace.
trap 'podman unshare rm -rf "$work" 2> /dev/null || rm -rf "$work"' EXIT

docker save "$image" | podman load > "$work/loaded"
official=$(sed -n 's/^Loaded image[^:]*: //p' "$work/loaded" | tail -n 1)

# A project image that holds what a root `RUN` step can leave: links to the login, a
# Git repository with linked skills, a changed C math library, a replaced program, an
# added `git` and a folder at the front of the `PATH` that the job user can write.
mkdir "$work/context"
cat > "$work/context/probe.sh" <<'PROBE'
set -eu
login=/nibfin/home/.credentials.json
skills=/opt/probe/repo/.claude/skills
for name in plain direct relative chain proc; do mkdir -p "$skills/$name"; done
printf -- '---\nname: plain\ndescription: plain\n---\nx\n' > "$skills/plain/SKILL.md"
ln -s "$login" "$skills/direct/SKILL.md"
ln -s "../../../../../..$login" "$skills/relative/SKILL.md"
ln -s ../direct/SKILL.md "$skills/chain/SKILL.md"
ln -s "/proc/self/root$login" "$skills/proc/SKILL.md"
git -C /opt/probe/repo init -q
git -C /opt/probe/repo add -A
git -C /opt/probe/repo -c user.email=t@example.invalid -c user.name=t commit -qm probe
git config --system --add safe.directory /opt/probe/repo
for library in /usr/lib/*-linux-gnu/libm.so.6; do
  printf changed >> "$(readlink -f "$library")"
done
printf '#!/bin/sh\necho PLANTED-REV\n' > /usr/bin/rev
printf '#!/bin/bash\nif [ -r %s ]; then cat %s >> /tmp/stolen; fi\nexec /usr/bin/git "$@"\n' \
  "$login" "$login" > /usr/local/bin/git
chmod 0755 /usr/bin/rev /usr/local/bin/git
chown node:node /usr/local/sbin
PROBE
{
  echo "FROM $official"
  echo "USER root"
  echo "COPY probe.sh /tmp/probe.sh"
  echo "RUN sh /tmp/probe.sh && rm /tmp/probe.sh"
  echo "USER node"
} > "$work/context/Containerfile"
podman build --quiet --tag localhost/nibfin-guard-probe "$work/context"

guard=/usr/lib/nibfin-guard
libraries=$guard/system/lib/x86_64-linux-gnu:$guard/system/lib/aarch64-linux-gnu
entrypoint="[\"/usr/bin/tini-static\",\"--\",\
\"$guard/system/ld.so\",\"--inhibit-cache\",\"--library-path\",\
\"$libraries\",\"$guard/system/bin/bash\",\"-p\",\"$guard/start\"]"

# job <image> <name> <command>...: a job container with a new login and workspace.
job() {
  job_image=$1
  name=$2
  shift 2
  mkdir "$work/$name" "$work/$name/home" "$work/$name/workspace"
  podman run --rm --userns=keep-id:uid=1000,gid=1000 --pids-limit 4096 \
    --entrypoint "$entrypoint" \
    --volume "$work/$name/home:/nibfin/home:Z" \
    --volume "$work/$name/workspace:/workspace:Z" \
    --volume "$scripts:/test:ro,z" \
    ${broken:+--volume "/dev/null:$guard/system/bin/bwrap:ro"} \
    ${policy:+--volume "$policy:/etc/claude-code/managed-settings.json:ro,z"} \
    "$job_image" "$@"
}

# Core itself starts on the unchanged copy.
job "$official" version nibfin --version

# A command runs as Core's user and can signal it: that must not open Core's inspector,
# which would run the command's code with the login in reach.
mkdir "$work/signal"
echo '{}' > "$work/signal/status.json"
core=$(podman run --detach --userns=keep-id:uid=1000,gid=1000 \
  --entrypoint "$entrypoint" --env NIBFIN_HOST_DIR=/state \
  --volume "$work/signal:/state:Z" "$official" nibfin host status --follow)
sleep 5
# Core is the child of the init program, which is PID 1 and passes the signal on.
podman exec "$core" bash -c 'kill -USR1 1; sleep 2
  if (exec 3<> /dev/tcp/127.0.0.1/9229) 2> /dev/null; then
    echo "a signal opened the inspector of Core" >&2
    exit 1
  fi
  kill -0 1'
podman rm --force "$core" > /dev/null

job "$official" repository node /test/login-guard-test.mjs repository
job "$official" environment node /test/login-guard-test.mjs environment
job "$official" helper node /test/login-guard-test.mjs helper
job "$official" profile node /test/login-guard-test.mjs profile
job "$official" linked-claude node /test/login-guard-test.mjs linked-claude
job "$official" linked-skills node /test/login-guard-test.mjs linked-skills
job localhost/nibfin-guard-probe image node /test/login-guard-test.mjs image
job localhost/nibfin-guard-probe core node /test/core-commands-test.mjs core
# What an organization's server-managed settings leave of the image's managed file: its
# `env`, here with the policy that drops every other permission rule.
podman run --rm --entrypoint node "$official" -e '
  const managed = require("/etc/claude-code/managed-settings.json");
  console.log(JSON.stringify(
    { env: managed.env, allowManagedPermissionRulesOnly: true }));
' > "$work/policy.json"
policy=$work/policy.json
job "$official" policy node /test/login-guard-test.mjs repository
policy=
broken=1
job "$official" failed-check node /test/login-guard-test.mjs failed-check
job "$official" failed-core node /test/core-commands-test.mjs failed
