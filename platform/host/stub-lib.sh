#!/usr/bin/env bash
# Stub writers shared by the installer tests (platform/host/test_install_*.sh). Source it after lib.sh's t_init (it needs
# $STUB_BIN); do not run it.
#
#   mkstub <name> <<'EOF' ... EOF        the body (stdin) runs under /bin/sh: POSIX only
#   mkstub_bash <name> <<'EOF' ... EOF   the body runs under bash: for arrays, ${v//a/b}, ${@: -1}, [[ ]], declare -A
#
# Every stub first appends one line to $CALL_LOG, byte for byte what lib.sh's t_stub writes: the name, then " <arg>" for
# each argument verbatim (unquoted, so an argument holding a space or a newline is written as is), then "\n".
#
# Why: an installer run makes thousands of stub calls (test_install_admin.sh made ~28k fakesudo calls alone). A bash
# start per call plus a separate open-and-append of the log per argument made these files CPU-bound; /bin/sh starts
# several times faster and one redirection opens the log once per call.

# _stub_write <shebang> <name>: the shared writer.
_stub_write() {
  local shebang="$1" name="$2"
  # The name is written into the stub unquoted, so refuse anything but a plain command name.
  if ! [[ "$name" =~ ^[A-Za-z0-9_.-]+$ ]]; then
    echo "stub-lib: refusing stub name '$name'" >&2
    exit 2
  fi
  {
    printf '%s\n' "$shebang"
    # shellcheck disable=SC2016 # $@, $a and $CALL_LOG expand when the stub runs.
    printf '{ printf %%s %s; for a in "$@"; do printf '"' %%s'"' "$a"; done; printf '"'\\\\n'"'; } >> "$CALL_LOG"\n' "$name"
    cat
  } > "$STUB_BIN/$name"
  chmod +x "$STUB_BIN/$name"
}

mkstub() { _stub_write '#!/bin/sh' "$1"; }
mkstub_bash() { _stub_write '#!/usr/bin/env bash' "$1"; }
