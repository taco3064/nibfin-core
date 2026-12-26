# Shared by the login guard's scripts, which run as `bash -p`, so nothing in the
# environment can add functions or startup files to them. Variables here start with
# `guard_`, locals included: assigning an exported name, or shadowing it with a local,
# would change what a command or MCP server gets.
guard_dir=/usr/lib/nibfin-guard
guard_var=/var/lib/nibfin-guard
guard_login=/nibfin/home
# The unchanged copy of the official image's loader, libraries and programs.
guard_system=$guard_dir/system
guard_loader=$guard_system/ld.so
guard_libraries=$guard_system/lib/x86_64-linux-gnu:$guard_system/lib/aarch64-linux-gnu

# Starts a program of the unchanged copy through the copied loader, which ignores the
# image's library cache, so no library of a project image is loaded.
guard_tool() {
  local guard_name=$1
  shift
  "$guard_loader" --inhibit-cache --library-path "$guard_libraries" \
    "$guard_system/bin/$guard_name" "$@"
}

# Fills the bwrap options that cover the login folder with an empty one, for a command
# of Claude Code and for a program Core starts itself: `guard_cover_first` goes before
# the caller's own mounts and `guard_cover_last` after them. It also takes the loader
# variables out of the calling shell: bwrap (and nsenter) start where the login is
# still in reach, so nothing that makes the loader or the C library load code may reach
# them, from an MCP server's `env` either. What runs behind the cover gets it back.
guard_cover() {
  local guard_name
  guard_cover_first=(--bind / / --dev-bind /dev /dev --bind /proc /proc
    --tmpfs "$guard_login")
  guard_cover_last=(--ro-bind "$guard_dir/sandbox" "$guard_var/ns")
  for guard_name in "${!LD_@}" GCONV_PATH LOCPATH NLSPATH GLIBC_TUNABLES; do
    [[ -n ${!guard_name+set} ]] || continue
    guard_cover_last+=(--setenv "$guard_name" "${!guard_name}")
    unset "$guard_name"
  done
  guard_cover_last+=(--unshare-user --die-with-parent)
}

# Runs a command in the commands' namespace, where the login folder is covered by an
# empty folder; only the folders Claude Code shares with commands are bound back. The
# folder of the guard's own programs is emptied too: Claude Code writes its `PATH`,
# which starts there, into its shell snapshot, and commands must find the job's own.
# `guard_binds` holds further bwrap options. Replaces the calling shell.
guard_binds=()
guard_sandbox() {
  local guard_folder=$PWD
  local guard_mounts=()
  local guard_name
  # The owner's certificates that lie in the login folder, as Core listed them. The
  # list is in Claude Code's view only, where every command comes from.
  local guard_source guard_target
  if [[ -r $guard_var/private/binds ]]; then
    while IFS= read -r -d '' guard_source && IFS= read -r -d '' guard_target; do
      guard_mounts+=(--ro-bind "$guard_source" "$guard_target")
    done < "$guard_var/private/binds"
  fi
  guard_cover
  for guard_name in projects shell-snapshots session-env; do
    guard_mounts+=(--bind-try "$guard_login/$guard_name" "$guard_login/$guard_name")
  done
  # The owner's skills, and the guard scripts Claude Code writes around `rm`.
  for guard_name in skills rm-guard; do
    guard_mounts+=(--ro-bind-try "$guard_login/$guard_name" "$guard_login/$guard_name")
  done
  exec "$guard_loader" --inhibit-cache --library-path "$guard_libraries" \
    "$guard_system/bin/nsenter" --user="$guard_var/ns/user" \
    --mount="$guard_var/ns/mnt" --preserve-credentials --wdns="$guard_folder" -- \
    "$guard_loader" --inhibit-cache --library-path "$guard_libraries" \
    "$guard_system/bin/bwrap" "${guard_cover_first[@]}" "${guard_mounts[@]}" \
    --tmpfs "$guard_dir/bin" --ro-bind-try "$guard_var/skills" "$guard_var/skills" \
    "${guard_binds[@]}" "${guard_cover_last[@]}" -- "$@"
}

# The environment a command gets: no credential variable, none of the values Core or
# the managed settings fixed to nothing, and the job's own `PATH`.
guard_command_environment() {
  local guard_name guard_value guard_list
  while read -r guard_name; do
    [[ -z $guard_name || $guard_name == \#* ]] || unset "$guard_name"
  done < "$guard_dir/credential-variables"
  for guard_list in fixed-variables region-variables; do
    while read -r guard_name; do
      [[ -z $guard_name || $guard_name == \#* ]] && continue
      guard_value=${!guard_name-unset}
      if [[ -z $guard_value || $guard_value == /dev/null ]]; then
        unset "$guard_name"
      fi
    done < "$guard_dir/$guard_list"
  done
  # Read-only in bash: kept from the command by not exporting them.
  export -n SHELLOPTS BASHOPTS
  for guard_name in PS4 LD_PRELOAD LD_AUDIT LD_LIBRARY_PATH BASH_ENV BUN_OPTIONS \
    GCONV_PATH LOCPATH OPENSSL_CONF OPENSSL_MODULES OPENSSL_ENGINES; do
    [[ -n ${!guard_name-unset} ]] || unset "$guard_name"
  done
  # The home Claude Code was not given.
  if [[ -n ${NIBFIN_GUARD_HOME-} && $HOME == /dev/null ]]; then
    export HOME=$NIBFIN_GUARD_HOME
  fi
  unset NIBFIN_GUARD_HOME
  # A certificate bundle made for Claude Code is not visible to commands, which follow
  # the owner's own links: give them the owner's values back.
  for guard_name in SSL_CERT_FILE SSL_CERT_DIR; do
    guard_value=NIBFIN_GUARD_$guard_name
    if [[ -n ${!guard_value-} ]]; then
      export "$guard_name=${!guard_value}"
    fi
    unset "$guard_value"
  done
  unset GIT_EXEC_PATH CLAUDE_CODE_SHELL CLAUDE_CODE_SHELL_PREFIX USE_BUILTIN_RIPGREP
  export SHELL=/bin/bash
  # An MCP server that names a `PATH` of its own keeps it.
  if [[ -n ${NIBFIN_GUARD_PATH-} && :$PATH: == *:"$guard_dir/bin":* ]]; then
    export PATH=$NIBFIN_GUARD_PATH
  fi
  unset NIBFIN_GUARD_PATH
}

# Runs a command line's program without the login: in the commands' namespace when
# called from Claude Code's view, and as it is when already inside it. Anywhere else
# it refuses, so nothing ever runs unprotected. The view is recognised first: its
# namespace file is a mount, which nothing in the view can remove.
guard_run() {
  if [[ -e $guard_var/ns/mnt ]]; then
    guard_command_environment
    guard_sandbox "$guard_loader" --inhibit-cache --library-path "$guard_libraries" \
      "$guard_system/bin/bash" -p "$guard_dir/supervise" "$$" "$@"
  fi
  if [[ -e $guard_var/ns/inside ]]; then
    exec "$@"
  fi
  echo "nibfin: the protection of the Claude login is not set up here" >&2
  exit 126
}
