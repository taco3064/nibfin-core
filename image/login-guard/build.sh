#!/bin/sh
# Fills <folder>/system, during the image build, with the official image's own loader,
# libraries and the few programs the login guard runs, for the architecture being
# built, and copies those programs into <folder>/bin. All of them are ordinary files.
# Usage: build.sh <folder> <cli>...
set -eu

dir=$1
shift
system=$dir/system
mkdir -p "$system/bin" "$system/lib" "$system/lib64"

# The regular files of coreutils, plus the other programs by name.
programs="$(dpkg -L coreutils | grep -E '^(/usr)?/s?bin/')"
for name in bwrap bash dash unshare nsenter mount umount pivot_root setpriv find \
  grep sed; do
  programs="$programs $(command -v "$name" || echo "/usr/sbin/$name")"
done
for program in $programs; do
  cp -L "$program" "$system/bin/${program##*/}"
done
cp -L "$system/bin/dash" "$system/bin/sh"

libraries=$(mktemp)
trap 'rm -f "$libraries"' EXIT
# The C library loads these by name, so no program lists them.
modules=$(find /usr/lib/*-linux-gnu -maxdepth 1 -name 'libnss_*.so.2')
for file in $system/bin/* $modules "$@"; do
  # A script has no libraries; ldd then fails.
  [ "$(head -c 4 "$file" | tail -c 3)" = ELF ] || continue
  ldd "$file" >> "$libraries"
done
if grep "not found" "$libraries" >&2; then
  exit 1
fi

# `name => /path (address)` lines, each copied under the name programs ask for.
awk '$2 == "=>" { print $1, $3 }' "$libraries" | sort -u |
  while read -r name path; do
    folder=$system/lib/$(basename "$(dirname "$path")")
    mkdir -p "$folder"
    cp -L "$path" "$folder/$name"
  done
for module in $modules; do
  cp -L "$module" "$system/lib/$(basename "$(dirname "$module")")/${module##*/}"
done

# The dynamic loader, at the path programs load it from and at one fixed name.
loader=$(awk '$1 ~ /\/ld-linux/ { print $1; exit }' "$libraries")
test -n "$loader"
mkdir -p "$system$(dirname "$loader")"
cp -L "$loader" "$system$loader"
cp -L "$loader" "$system/ld.so"

# The per-model Vertex region variables, such as VERTEX_REGION_CLAUDE_4_5_SONNET, that
# the installed CLI reads. Each chooses the address of one model's requests, so a
# repository must not set it (they are fixed like the variables of fixed-variables).
# The CLI is a binary that stores its names back to back, so each one is cut where it
# ends. A name of another form fails the build instead of staying open.
family='(OPUS|SONNET|HAIKU|FABLE|MYTHOS)'
region="VERTEX_REGION_CLAUDE_(([0-9]+_)+$family|$family(_[0-9]+)+)"
found=$(for file in "$@"; do
  LC_ALL=C grep -aohE 'VERTEX_REGION_[A-Z0-9_]+' "$file" || :
done | sed 's/VERTEX_REGION_/\n&/g' | grep -vxE '|VERTEX_REGION_(CLAUDE_)?' | sort -u)
if printf '%s\n' "$found" | grep -vE "^$region([A-Z]|$)" >&2; then
  echo "build.sh: cannot read these region variables of the CLI" >&2
  exit 1
fi
printf '%s\n' "$found" | sed -E "s/^($region).*/\1/" | sort -u > "$dir/region-variables"

# Claude Code's `PATH` is <folder>/bin alone; its git, gh and node are the guard's.
for program in "$system/bin"/*; do
  [ -e "$dir/bin/${program##*/}" ] || cp "$program" "$dir/bin/"
done
chmod -R go-w "$dir"
