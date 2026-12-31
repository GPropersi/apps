#!/usr/bin/env bash
# app-rename.sh: rename an app inside the repository and print the ordered checklist for everything that cannot be a repo
# edit. Offline: no network, ssh, docker or host call.
#
#   platform/scaffold/app-rename.sh OLD NEW [--hostname LABEL] [--display-name TEXT]
#   make app-rename OLD=<name> NEW=<name> [HOSTNAME=<label>] [DISPLAY_NAME=<text>]
#
# What changes: `git mv apps/OLD apps/NEW`; in app.yaml the `name:` (OLD is appended to `previous_names:`, `notifs_id:` is
# kept exactly); the Go module path and every import of it, the `app_<name>` package identifier of appmeta.go and its
# import alias, web/src/appName.ts, the web package name (package.json and lock), the page title, the README title,
# `apps/OLD` and `APP=OLD` references in test scripts and docs, and the `apps/OLD/...` keys of platform/lint/hygiene-allow.txt.
# The template is read from the old app.yaml (an unknown one is refused before anything is staged); for fastapi-react and
# flask the pyproject.toml project name and the uv.lock root package are rewritten in their PEP 503 normalised form.
# For node-hono the package.json name, the lock's top-level and packages[""] names, the web package and its lock, and the
# heading literal of web/src/App.test.tsx are rewritten (a dependency entry sharing the old name stays as it is).
# Only these name shapes are rewritten: the same word used as a domain term (a table, a UI label, prose) is left alone.
#
# Hostname, in two stages: the deploy gate refuses NEW while OLD is still registered and claims OLD's address, so NEW never
# keeps it for the cut-over. Without HOSTNAME, NEW is served at its own name (the `hostname:` line is removed, which means
# "served at the name"), and the checklist ends with a follow-up `make app-rehost APP=NEW HOSTNAME=<OLD's address>` for after
# OLD is removed. With HOSTNAME=<label>, the label is the final address and there is no follow-up.
#
# All edits are made on a staged copy, validated there, and only then moved into place; a refusal or a failure leaves apps/
# byte-identical (a failure after the move is rolled back).
#
# Exit 0: renamed (the checklist is printed). Exit 1: refused or failed; apps/ is exactly as before. Exit 2: usage.
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# SC1091: sourced by relative path.
# shellcheck source=../lib/yaml-subset.sh disable=SC1091
. "$here/../lib/yaml-subset.sh"
repo="$(cd "$here/../.." && pwd)"
apps="$repo/apps"
hygiene="$repo/platform/lint/hygiene-allow.txt"
template="$here/RENAME-CHECKLIST.md.tmpl"

die() { echo "app-rename: $*" >&2; exit 1; }
usage() {
  echo "usage: app-rename.sh OLD NEW [--hostname LABEL] [--display-name TEXT]" >&2
  exit 2
}

old=""
new=""
label=""
display=""
have_label=0
have_display=0
while [ $# -gt 0 ]; do
  case "$1" in
    --hostname) [ $# -ge 2 ] || usage; label="$2"; have_label=1; shift 2 ;;
    --display-name) [ $# -ge 2 ] || usage; display="$2"; have_display=1; shift 2 ;;
    -h | --help) sed -n '2,24p' "$0"; exit 0 ;;
    -*) echo "app-rename: unknown argument: $1" >&2; usage ;;
    *)
      if [ -z "$old" ]; then old="$1"; elif [ -z "$new" ]; then new="$1"; else usage; fi
      shift
      ;;
  esac
done
[ -n "$old" ] || { echo "app-rename: OLD is required" >&2; usage; }
[ -n "$new" ] || { echo "app-rename: NEW is required" >&2; usage; }
if [ "$have_label" -eq 1 ] && [ -z "$label" ]; then echo "app-rename: --hostname needs a value" >&2; usage; fi
if [ "$have_display" -eq 1 ] && [ -z "$display" ]; then echo "app-rename: --display-name needs a value" >&2; usage; fi

stage=""
moved=0
changed=()
rollback_hygiene=0
done_ok=0
cleanup() {
  local rc=$?
  # Any exit after the move that did not finish (a failed write, a signal) restores the originals before the backups go.
  if [ "$done_ok" -eq 0 ] && { [ "$moved" -eq 1 ] || [ "$rollback_hygiene" -eq 1 ]; }; then rollback; fi
  [ -z "$stage" ] || rm -rf -- "$stage"
  return "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

# Names become part of sed expressions and paths, so their shape is checked before anything else.
name_re='^[a-z][a-z0-9-]{1,30}$'
[[ "$old" =~ $name_re ]] || die "refused: OLD '$old' must match ^[a-z][a-z0-9-]{1,30}\$"
[[ "$new" =~ $name_re ]] || die "refused: NEW '$new' must match ^[a-z][a-z0-9-]{1,30}\$ (lowercase letters, digits, hyphens)"
[ "$old" != "$new" ] || die "refused: NEW '$new' equals OLD"
if [ "$have_label" -eq 1 ]; then
  [[ "$label" =~ $name_re ]] || die "refused: hostname '$label' must match ^[a-z][a-z0-9-]{1,30}\$ (one DNS label: lowercase letters, digits, hyphens)"
fi
case "$display" in
  *$'\n'* | *$'\r'*) die "refused: the display name must be a single line" ;;
  *) ;;
esac

old_yaml="$apps/$old/app.yaml"
[ -d "$apps/$old" ] && [ ! -L "$apps/$old" ] && [ -f "$old_yaml" ] && [ ! -L "$old_yaml" ] || die "refused: unknown app '$old' (no apps/$old/app.yaml)"
[ ! -e "$apps/$new" ] && [ ! -L "$apps/$new" ] || die "refused: apps/$new/ already exists"

work="$(mktemp -d)" || die "cannot create a temp directory"
stage="$work"

# ---- NEW: the name rules (validator), then current and previous names of every app ----
mkdir -p -- "$work/pre/$new"
{
  printf 'schema_version: 1\nname: %s\nowner: gpropersi\npurpose: rename check\ntemplate: go-react\nmemory_cap: 64m\nport: 8080\n' "$new"
  [ "$have_display" -eq 0 ] || printf 'display_name: %s\n' "$display"
} > "$work/pre/$new/app.yaml"
if ! out="$("$here/../registry/validate-app-yaml.sh" "$work/pre/$new/app.yaml" 2>&1)"; then
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    printf 'app-rename: refused: %s\n' "${line//"$work/pre/$new/app.yaml: "/}" >&2
  done <<< "$out"
  exit 1
fi

pg_new="${new//-/_}"
for yaml in "$apps"/*/app.yaml; do
  [ -f "$yaml" ] || continue
  rel="${yaml#"$repo"/}"
  existing="$(awk '/^name:/ { sub(/^name:[ \t]*/, ""); sub(/[ \t]+$/, ""); gsub(/^["\047]|["\047]$/, ""); print; exit }' "$yaml")"
  [ -n "$existing" ] || continue
  if [ "$existing" = "$new" ] || [ "${existing//-/_}" = "$pg_new" ]; then
    die "refused: the name '$new' (Postgres identifier '$pg_new') is already declared by $rel"
  fi
  flat="$work/flat.$$"
  if ys_flatten < "$yaml" > "$flat" 2> /dev/null; then
    if ys_list "$flat" previous_names | grep -qxF -- "$new"; then
      die "refused: the name '$new' is a previous name of '$existing' ($rel)"
    fi
  fi
done

# ---- the hostname ----
old_flat="$work/old.flat"
if ! out="$("$here/../registry/validate-app-yaml.sh" "$old_yaml" 2>&1)"; then
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    printf 'app-rename: refused (apps/%s/app.yaml is invalid): %s\n' "$old" "$line" >&2
  done <<< "$out"
  exit 1
fi
ys_flatten < "$old_yaml" > "$old_flat" 2> /dev/null || die "refused: apps/$old/app.yaml cannot be read"
h_old="$(ys_get "$old_flat" hostname)"
[ -n "$h_old" ] || h_old="$old"
h_old="${h_old#[\"\']}"
h_old="${h_old%[\"\']}"
temp="$new"
[ "$have_label" -eq 0 ] || temp="$label"
if [ "$temp" = "$h_old" ]; then
  if [ "$have_label" -eq 1 ]; then
    die "refused: HOSTNAME '$temp' is the address apps/$old serves at; both would claim it while '$old' is still registered"
  fi
  die "refused: the default address for '$new' is '$new', which is the address apps/$old serves at, so both would claim it during the cut-over; pass HOSTNAME=<other label> (the final address, no follow-up) or choose another NEW"
fi
old_template="$(ys_get "$old_flat" template)"
old_template="${old_template#[\"\']}"
old_template="${old_template%[\"\']}"
# Fail closed: only templates whose name shapes are known are renamed (an unknown one could leave the old name behind).
case "$old_template" in
  go-react | go-htmx | fastapi-react | flask | node-hono) ;;
  *) die "refused: apps/$old/app.yaml declares template '$old_template', which app-rename does not know how to rename (nothing was changed)" ;;
esac
old_notifs_id="$(ys_get "$old_flat" notifs_id)"
[ -n "$old_notifs_id" ] || die "refused: apps/$old/app.yaml has no notifs_id (make lint requires one)"

# ---- stage a copy of the app (never node_modules or build output) ----
copy_tree() {
  tar -C "$1" --exclude=node_modules --exclude=./web/dist --exclude=.git --exclude=.venv --exclude=__pycache__ -cf - . | tar -C "$2" -xf -
}
mkdir -p -- "$work/stage/$new" "$work/orig" || die "cannot create the staging directory"
copy_tree "$apps/$old" "$work/stage/$new" || die "copying apps/$old to the staging directory failed"
if links="$(find "$work/stage/$new" -type l)" && [ -n "$links" ]; then
  die "refused: apps/$old contains symlinks: ${links//"$work/stage/$new"\//}"
fi
if names="$(find "$work/stage/$new" -name '*
*')" && [ -n "$names" ]; then
  die "refused: apps/$old contains a path with a newline"
fi

# ---- rewrite the name shapes (each applied twice: adjacent matches share a boundary character) ----
old_id="${old//-/_}"
new_id="${new//-/_}"
b='[^A-Za-z0-9_-]'
w='[^A-Za-z0-9_]'
exprs=(
  -e "s#(^|$b)apps/$old($b|\$)#\\1apps/$new\\2#g"
  -e "s#(^|$w)app_$old_id($w|\$)#\\1app_$new_id\\2#g"
  -e "s#(^|$w)APP=$old($b|\$)#\\1APP=$new\\2#g"
  -e "s#\"$old-web\"#\"$new-web\"#g"
  -e "s#<title>$old</title>#<title>$new</title>#g"
  -e "s#(APP_NAME = \")$old(\")#\\1$new\\2#g"
  -e "s#(^|$b)apps/$old($b|\$)#\\1apps/$new\\2#g"
  -e "s#(^|$w)app_$old_id($w|\$)#\\1app_$new_id\\2#g"
  -e "s#(^|$w)APP=$old($b|\$)#\\1APP=$new\\2#g"
)
# fastapi-react's App.test.tsx asserts the page heading (APP_NAME) as a literal; it follows the name.
case "$old_template" in
  fastapi-react | node-hono) exprs+=(-e "s#(toHaveTextContent\\(\")$old(\"\\))#\\1$new\\2#g") ;;
  *) ;;
esac

# rewrite_file <file> [extra sed args...]: rewrite in place when the content changes; prints "changed" for a change.
rewrite_file() {
  local file="$1"
  shift
  sed -E "${exprs[@]}" "$@" "$file" > "$file.rn" || return 1
  if cmp -s -- "$file" "$file.rn"; then
    rm -f -- "$file.rn"
  else
    chmod "$(stat -c %a -- "$file")" -- "$file.rn" || return 1
    mv -f -- "$file.rn" "$file" || return 1
    echo changed
  fi
}

files=()
while IFS= read -r -d '' f; do files+=("$f"); done < <(find "$work/stage/$new" -type f -print0)
for f in "${files[@]}"; do
  rel="${f#"$work/stage/$new"/}"
  [ "$rel" != "app.yaml" ] || continue
  grep -Iq . -- "$f" || continue # empty and binary files are never rewritten
  extra=()
  [ "$rel" != "README.md" ] || extra=(-e "1s/^# ${old}[[:space:]]*\$/# ${new}/")
  [ "$rel" != "web/public/manifest.webmanifest" ] || extra=(-e "s#^([[:space:]]*\"(name|short_name)\": \")${old}(\")#\\1${new}\\3#")
  res="$(rewrite_file "$f" ${extra[@]+"${extra[@]}"})" || die "rewriting $rel failed"
  [ -z "$res" ] || changed+=("$rel")
done

# ---- Python templates: the project name (pyproject.toml) and the root package of uv.lock, in PEP 503 normalised form ----
# Only the [project] name and the lock's virtual root package are touched: a dependency that happens to share the old
# name (a package called `click`) must stay as it is.
case "$old_template" in
  fastapi-react | flask)
    pyn() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]' | sed -E 's/[-_.]+/-/g'; }
    old_py="$(pyn "$old")"
    new_py="$(pyn "$new")"
    for rel in pyproject.toml uv.lock; do
      f="$work/stage/$new/$rel"
      [ -f "$f" ] || die "refused: apps/$old has no $rel (a $old_template app carries one)"
      OLD_PY="$old_py" NEW_PY="$new_py" KIND="$rel" awk '
        function flush(   i) {
          for (i = 1; i <= n; i++) {
            if (root && buf[i] == "name = \"" ENVIRON["OLD_PY"] "\"") { print "name = \"" ENVIRON["NEW_PY"] "\""; hit++ }
            else print buf[i]
          }
          n = 0; root = 0
        }
        ENVIRON["KIND"] == "pyproject.toml" {
          if ($0 ~ /^\[/) sect = $0
          if (sect == "[project]" && $0 == "name = \"" ENVIRON["OLD_PY"] "\"") { print "name = \"" ENVIRON["NEW_PY"] "\""; hit++ } else print
          next
        }
        /^\[\[package\]\]$/ { flush() }
        { buf[++n] = $0; if ($0 == "source = { virtual = \".\" }") root = 1 }
        END { if (ENVIRON["KIND"] == "uv.lock") flush(); exit (hit == 1) ? 0 : 1 }' "$f" > "$f.rn" \
        || die "refused: $rel of apps/$old does not hold exactly one project/root name \"$old_py\" (nothing was changed)"
      if cmp -s -- "$f" "$f.rn"; then
        rm -f -- "$f.rn"
      else
        chmod "$(stat -c %a -- "$f")" -- "$f.rn" || die "chmod of the staged $rel failed"
        mv -f -- "$f.rn" "$f" || die "staging $rel failed"
        case " ${changed[*]-} " in *" $rel "*) ;; *) changed+=("$rel") ;; esac
      fi
    done
    ;;
  *) ;;
esac

# ---- node-hono: the root package name (package.json and the lock's top-level and packages[""] names) ----
# The web names ("<old>-web", in web/package.json and its lock) are already rewritten by the shared expressions. Only the
# exact name lines are touched: a dependency that shares the old name (an entry under "node_modules/...") stays as it is.
case "$old_template" in
  node-hono)
    for rel in package.json package-lock.json; do
      f="$work/stage/$new/$rel"
      [ -f "$f" ] || die "refused: apps/$old has no $rel (a node-hono app carries one)"
      OLD_N="$old" NEW_N="$new" KIND="$rel" awk '
        BEGIN { want = (ENVIRON["KIND"] == "package.json") ? 1 : 2 }
        $0 == "  \"name\": \"" ENVIRON["OLD_N"] "\"," && !top { print "  \"name\": \"" ENVIRON["NEW_N"] "\","; top = 1; hit++; next }
        $0 == "    \"\": {" { inroot = 1 }
        inroot && $0 == "      \"name\": \"" ENVIRON["OLD_N"] "\"," { print "      \"name\": \"" ENVIRON["NEW_N"] "\","; inroot = 0; hit++; next }
        $0 ~ /^    "[^"]+": \{/ && $0 != "    \"\": {" { inroot = 0 }
        { print }
        END { exit (hit == want) ? 0 : 1 }' "$f" > "$f.rn" \
        || die "refused: $rel of apps/$old does not hold exactly the expected root name \"$old\" (nothing was changed)"
      if cmp -s -- "$f" "$f.rn"; then
        rm -f -- "$f.rn"
      else
        chmod "$(stat -c %a -- "$f")" -- "$f.rn" || die "chmod of the staged $rel failed"
        mv -f -- "$f.rn" "$f" || die "staging $rel failed"
        case " ${changed[*]-} " in *" $rel "*) ;; *) changed+=("$rel") ;; esac
      fi
    done
    ;;
  *) ;;
esac

# ---- app.yaml: name, previous_names, hostname, display_name (the key order of the file is kept) ----
yaml_stage="$work/stage/$new/app.yaml"
[ -f "$yaml_stage" ] || die "apps/$old has no app.yaml to stage"
has_prev=0
grep -q '^previous_names:' "$old_yaml" && has_prev=1
has_host=0
grep -q '^hostname:' "$old_yaml" && has_host=1
has_disp=0
grep -q '^display_name:' "$old_yaml" && has_disp=1
host_mode="set"
[ "$temp" != "$new" ] || host_mode="delete"
if [ "$host_mode" = "delete" ] && [ "$has_host" -eq 0 ]; then host_mode="keep"; fi
OLD_V="$old" NEW_V="$new" HOST_V="$temp" DISP_V="$display" HOST_MODE="$host_mode" HAS_PREV="$has_prev" HAS_HOST="$has_host" HAS_DISP="$has_disp" HAVE_DISP="$have_display" \
  awk '
  function emit_new_keys() {
    if (ENVIRON["HAS_PREV"] == "0") { print "previous_names:"; print "  - " ENVIRON["OLD_V"] }
    if (ENVIRON["HAS_HOST"] == "0" && ENVIRON["HOST_MODE"] == "set") print "hostname: " ENVIRON["HOST_V"]
    if (ENVIRON["HAS_DISP"] == "0" && ENVIRON["HAVE_DISP"] == "1") print "display_name: " ENVIRON["DISP_V"]
  }
  inprev && !/^[ \t]*-[ \t]/ { print "  - " ENVIRON["OLD_V"]; inprev = 0 }
  /^name:/ { print "name: " ENVIRON["NEW_V"]; names++; emit_new_keys(); next }
  /^hostname:/ {
    if (ENVIRON["HOST_MODE"] == "set") print "hostname: " ENVIRON["HOST_V"]
    else if (ENVIRON["HOST_MODE"] == "keep") print
    next
  }
  /^display_name:/ { if (ENVIRON["HAVE_DISP"] == "1") print "display_name: " ENVIRON["DISP_V"]; else print; next }
  /^previous_names:/ {
    v = $0; sub(/^previous_names:/, "", v); sub(/[ \t]+#.*$/, "", v); gsub(/[ \t\r]/, "", v)
    if (v != "") bad = 1
    print; inprev = 1; next
  }
  { print }
  END {
    if (inprev) print "  - " ENVIRON["OLD_V"]
    exit (names == 1 && !bad) ? 0 : 1
  }' "$old_yaml" > "$yaml_stage.new" || die "refused: apps/$old/app.yaml must have exactly one name: line and previous_names: (if present) as a block list"
chmod "$(stat -c %a -- "$old_yaml")" -- "$yaml_stage.new" || die "chmod of the staged app.yaml failed"
mv -f -- "$yaml_stage.new" "$yaml_stage" || die "staging app.yaml failed"
changed+=("app.yaml")

# ---- validate the staged app.yaml ----
report() { # <label> <output>
  local line
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    line="${line//"$yaml_stage"/apps/$new/app.yaml}"
    printf 'app-rename: refused (%s): %s\n' "$1" "$line" >&2
  done <<< "$2"
}
if ! out="$("$here/../registry/validate-app-yaml.sh" "$yaml_stage" 2>&1)"; then
  report "app.yaml" "$out"
  die "nothing was changed (apps/ is unchanged)"
fi
others=()
for other in "$apps"/*/app.yaml; do
  [ -f "$other" ] || continue
  others+=("$other")
done
if ! out="$("$here/../registry/check-unique-hosts.sh" "${others[@]}" "$yaml_stage" 2>&1)"; then
  report "unique hosts" "$out"
  die "nothing was changed (apps/ is unchanged)"
fi
new_flat="$work/new.flat"
ys_flatten < "$yaml_stage" > "$new_flat" 2> /dev/null || die "the staged app.yaml cannot be read"
[ "$(ys_get "$new_flat" name)" = "$new" ] || die "internal error: the staged name is not '$new'"
[ "$(ys_get "$new_flat" notifs_id)" = "$old_notifs_id" ] || die "internal error: notifs_id changed (it must never)"
ys_list "$new_flat" previous_names | grep -qxF -- "$old" || die "internal error: previous_names lacks '$old'"

# ---- hygiene-allow.txt keys ----
hygiene_stage=""
if [ -f "$hygiene" ]; then
  hygiene_stage="$work/hygiene-allow.txt"
  cp -p -- "$hygiene" "$hygiene_stage" || die "staging hygiene-allow.txt failed"
  res="$(rewrite_file "$hygiene_stage")" || die "rewriting hygiene-allow.txt failed"
  [ -n "$res" ] || hygiene_stage=""
fi

# ---- the move: from here on a failure is rolled back ----
mover() { # <from> <to> (relative to apps/): git mv when tracked, else mv
  local from="$1" to="$2"
  if git -C "$repo" ls-files --error-unmatch -- "apps/$from/app.yaml" > /dev/null 2>&1; then
    git -C "$repo" mv -- "apps/$from" "apps/$to"
  else
    mv -- "$apps/$from" "$apps/$to"
  fi
}
rollback() {
  local rel rc=0
  echo "app-rename: failure after the move; rolling back" >&2
  if [ "$moved" -eq 1 ]; then
    for rel in "${changed[@]}"; do
      [ ! -f "$work/orig/$rel" ] || cp -p -- "$work/orig/$rel" "$apps/$new/$rel" || rc=1
    done
    mover "$new" "$old" || rc=1
    moved=0
  fi
  if [ "$rollback_hygiene" -eq 1 ]; then
    cp -p -- "$work/orig/hygiene-allow.txt" "$hygiene" || rc=1
    rollback_hygiene=0
  fi
  [ "$rc" -eq 0 ] || echo "app-rename: ROLLBACK INCOMPLETE: check 'git status' and apps/$old, apps/$new" >&2
}

# Render the checklist before anything moves, so a missing template changes nothing.
followup=1
[ "$have_label" -eq 0 ] || followup=0
app_id="apps_$old_notifs_id"
render() {
  awk -v followup="$followup" '
    /^@@IF_FOLLOWUP@@$/ { skip = (followup == 0); next }
    /^@@END_FOLLOWUP@@$/ { skip = 0; next }
    /^@@IF_EXPLICIT@@$/ { skip = (followup == 1); next }
    /^@@END_EXPLICIT@@$/ { skip = 0; next }
    !skip { print }' "$template" \
    | sed -e "s#@OLD_DB@#$old_id#g" -e "s#@NEW_DB@#$new_id#g" -e "s#@OLD@#$old#g" -e "s#@NEW@#$new#g" \
      -e "s#@H_OLD@#$h_old#g" -e "s#@TEMP@#$temp#g" -e "s#@APP_ID@#$app_id#g"
}
[ -f "$template" ] || die "checklist template missing: platform/scaffold/RENAME-CHECKLIST.md.tmpl (nothing was changed)"
checklist="$(render)" || die "rendering the checklist failed (nothing was changed)"

# Back up every file that will be overwritten after the move.
for rel in "${changed[@]}"; do
  mkdir -p -- "$work/orig/$(dirname "$rel")" || die "cannot create the backup directory"
  cp -p -- "$apps/$old/$rel" "$work/orig/$rel" || die "backing up apps/$old/$rel failed"
done
if [ -n "$hygiene_stage" ]; then cp -p -- "$hygiene" "$work/orig/hygiene-allow.txt" || die "backing up hygiene-allow.txt failed"; fi

mover "$old" "$new" || die "moving apps/$old to apps/$new failed (nothing was changed)"
moved=1
for rel in "${changed[@]}"; do
  # A failure here exits through die; the EXIT trap (cleanup) then rolls back, as it does for an interrupt.
  cp -p -- "$work/stage/$new/$rel" "$apps/$new/$rel" || die "writing apps/$new/$rel failed; rolled back"
done
if [ -n "$hygiene_stage" ]; then
  rollback_hygiene=1
  cp -p -- "$hygiene_stage" "$hygiene" || die "writing hygiene-allow.txt failed; rolled back"
fi
done_ok=1

echo "app-rename: apps/$old/ is now apps/$new/ (notifs_id '$old_notifs_id' and app_id '$app_id' unchanged; '$old' added to previous_names)."
if [ "$followup" -eq 1 ]; then
  echo "app-rename: '$new' is served at '$new' for the cut-over; the checklist ends with 'make app-rehost APP=$new HOSTNAME=$h_old'."
else
  echo "app-rename: '$new' is served at the final address '$temp'."
fi
# Leftover shapes outside the app (docs, workflows, scripts naming apps/OLD): reported, never edited.
if left="$(grep -rIlE -- "(^|[^A-Za-z0-9_-])apps/$old([^A-Za-z0-9_-]|\$)" "$repo" --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=dist 2> /dev/null)" && [ -n "$left" ]; then
  echo "app-rename: still naming apps/$old (review by hand):" >&2
  printf '  %s\n' "${left//"$repo"\//}" >&2
fi
echo
printf '%s\n' "$checklist"
