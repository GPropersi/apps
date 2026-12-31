#!/usr/bin/env bash
# check-template-copies.sh: the helper drift lint `make lint` enforces. Each problem prints `<path>: <reason>` on stdout
# and the script exits 1 (2 on usage).
#
#   platform/lint/check-template-copies.sh [--root DIR]      DIR is a git work tree (default: the git top level)
#
# The go-react template's Go helper package, templates/go-react/internal/platform/, is the single source of truth and is
# copied into every Go app by `make app-new` (an app's Docker build context is apps/<name>/ only, so it cannot import
# from templates/). templates/go-htmx/internal/platform/ (when tracked) must equal it too. For every tracked
# apps/<name>/app.yaml declaring `template: go-react` or `template: go-htmx`:
#   1. apps/<name>/internal/platform/ must hold the same file set as the template's, every file byte-identical;
#      a mismatch lists the differing files, with the fix (copy the template's directory over the app's);
#   2. the template's helper directory must not contain the placeholder app name.
# Also, for go-react apps only, the member picker web/src/Combobox.tsx and Combobox.test.tsx, when both the template and
# the app track them, must be byte-identical.
# The shared push files (web/src/webpush.ts, webpush-util.ts, sha256.ts, their tests, sw.test.ts and test-caches.ts) are
# compared the same way, and web/public/sw.js too, but only for an app that also tracks web/src/webpush.ts (an app with
# its own service worker is left alone). The three React templates must carry an identical web/public/sw.js.
# Template to template: every file under templates/fastapi-react/web/src/ and templates/node-hono/web/src/ must match
# go-react's (same file set, same index entries), except appName.ts (it carries the template name) and App.test.tsx,
# which names the template once and must match after that name is swapped back. Each pair is skipped silently when
# either side has no tracked files there.
# Python family: templates/fastapi-react/appplatform is the source of truth for templates/flask/appplatform and every
# apps/*/appplatform whose app.yaml declares `template: fastapi-react` or `template: flask` (same rules, a missing source
# fails only when such an app or a tracked flask copy needs it). Template to template, skipped silently when either side
# has no tracked files: the flask static files and test/app_js.test.mjs equal go-htmx's, and the notifs-app-ids.txt
# fixture of both Python templates equals go-react's, and flask's app/tests/golden (the fragment goldens and inputs.json)
# equals go-htmx's internal/app/testdata/golden.
# Node family: templates/node-hono/appplatform (testdata/pki included) is the source of truth for every
# apps/*/appplatform whose app.yaml declares `template: node-hono`; it never names tmplnodehono, its
# testdata/notifs-app-ids.txt equals go-react's (templates only), and a Node app with no appplatform/ fails. A missing
# source fails only when such an app is tracked. Families key on `template:`, never on the directory name.
# Compares git index entries (mode and blob hash), so a symlink or an executable-bit difference is drift too. Reads only
# git-tracked files, so a file that is not `git add`ed is not seen. With no go-react app the lint passes trivially.
set -uo pipefail

root=""
while [ $# -gt 0 ]; do
  case "$1" in
    --root) [ $# -ge 2 ] || { echo "missing value for --root" >&2; exit 2; }; root="$2"; shift 2 ;;
    -h | --help) sed -n '2,34p' "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
[ -n "$root" ] || root="$(git rev-parse --show-toplevel)" || exit 2

placeholder="tmpl""goreact"
helper="templates/go-react/internal/platform"
web_files=(web/src/Combobox.tsx web/src/Combobox.test.tsx web/src/webpush.ts web/src/webpush-util.ts web/src/sha256.ts
  web/src/webpush.test.ts web/src/webpush-util.test.ts web/src/sha256.test.ts web/src/sw.test.ts web/src/test-caches.ts)
sw_file=web/public/sw.js
fix="copy the go-react directory over the stale one: rm -r <apps/<name>|templates/go-htmx>/internal/platform && cp -R $helper <apps/<name>|templates/go-htmx>/internal/platform"

problems=0
problem() {
  echo "$1: $2"
  problems=$((problems + 1))
}

tracked="$(git -C "$root" ls-files -z -- 'apps/*' 'templates/*' 'platform/status/*' 'platform/access/*' | tr '\0' '\n')" || exit 2

# top_value <app.yaml path> <key>: the top-level scalar, quotes removed.
top_value() {
  awk -v k="$2" '
    index($0, k ":") == 1 { sub(/^[^:]*:[ \t]*/, ""); sub(/[ \t]+$/, ""); gsub(/^["\047]|["\047]$/, ""); print; exit }' "$root/$1"
}

# files_under <dir>: tracked files under dir, relative to it.
files_under() {
  local p="$1/"
  grep -F -- "$p" <<< "$tracked" | awk -v p="$p" 'index($0, p) == 1 { print substr($0, length(p) + 1) }' | LC_ALL=C sort
}

# entry <dir> <relative file>: the index entry "mode blob-hash" of a tracked file. Comparing these (not file contents)
# also catches a symlink (mode 120000) or an executable-bit difference, and reads only tracked state.
entry() {
  git -C "$root" ls-files -s -- "$1/$2" | awk '{ print $1 " " $2; exit }'
}

template_files="$(files_under "$helper")"

# 2. the template's helper directory never names the placeholder app.
if [ -n "$template_files" ]; then
  while IFS= read -r f; do
    if [[ "$f" == *"$placeholder"* ]] || grep -qa -- "$placeholder" "$root/$helper/$f"; then
      problem "$helper/$f" "names the placeholder app '$placeholder' (the helper package is copied into every app unchanged)"
    fi
  done <<< "$template_files"
fi

# compare_to <source dir> <source files> <fix text> <dir> <what>: dir's tracked file set and index entries must equal the
# source's. Returns 1 after reporting a problem, 0 when identical.
compare_to() {
  local src="$1" src_files="$2" fixtext="$3" d="$4" what="$5" files differ="" f
  files="$(files_under "$d")"
  if [ -z "$files" ]; then
    problem "$d" "missing: a $what carries a copy of $src ($fixtext)"
    return 1
  fi
  while IFS= read -r f; do
    if ! grep -qxF -- "$f" <<< "$files"; then
      differ="$differ $f(missing)"
    elif [ "$(entry "$src" "$f")" != "$(entry "$d" "$f")" ]; then
      differ="$differ $f(differs)"
    fi
  done <<< "$src_files"
  while IFS= read -r f; do
    grep -qxF -- "$f" <<< "$src_files" || differ="$differ $f(extra)"
  done <<< "$files"
  if [ -n "$differ" ]; then
    problem "$d" "differs from $src:$differ ($fixtext)"
    return 1
  fi
  return 0
}

# compare_helpers <dir> <what>: the same against the go-react helper.
compare_helpers() { compare_to "$helper" "$template_files" "$fix" "$1" "$2"; }

# 1b. templates/go-htmx's own helper copy, when tracked (skipped silently while absent), equals go-react's.
if [ -n "$template_files" ] && [ -n "$(files_under templates/go-htmx/internal/platform)" ]; then
  compare_helpers templates/go-htmx/internal/platform "templates/go-htmx template"
fi

# 1. every go-react or go-htmx app's copy equals the go-react template's.
while IFS= read -r yaml; do
  [ -n "$yaml" ] || continue
  case "$yaml" in apps/*/app.yaml) ;; *) continue ;; esac
  dir="${yaml%/app.yaml}"
  case "${dir#apps/}" in */*) continue ;; *) ;; esac
  tpl_name="$(top_value "$yaml" template)"
  case "$tpl_name" in go-react | go-htmx) ;; *) continue ;; esac
  if [ -z "$template_files" ]; then
    problem "$dir" "declares template $tpl_name but $helper has no tracked files to compare against"
    continue
  fi
  compare_helpers "$dir/internal/platform" "$tpl_name app" || continue
  # 3. a copied web file (the member picker) the app carries equals the template's. go-react only; an app without the
  # file is not flagged: the picker is optional.
  [ "$tpl_name" = "go-react" ] || continue
  for wf in "${web_files[@]}"; do
    [ -n "$(entry templates/go-react "$wf")" ] || continue
    [ -n "$(entry "$dir" "$wf")" ] || continue
    if [ "$(entry templates/go-react "$wf")" != "$(entry "$dir" "$wf")" ]; then
      problem "$dir/$wf" "differs from templates/go-react/$wf (copy the template's file over the app's)"
    fi
  done
  # the service worker is compared only for an app that also tracks the shared push module; an app with its own worker
  # (no web/src/webpush.ts) is left alone.
  if [ -n "$(entry "$dir" web/src/webpush.ts)" ] && [ -n "$(entry templates/go-react "$sw_file")" ]; then
    if [ -z "$(entry "$dir" "$sw_file")" ]; then
      problem "$dir/$sw_file" "missing: an app tracking web/src/webpush.ts carries templates/go-react/$sw_file (copy the template's file over it)"
    elif [ "$(entry templates/go-react "$sw_file")" != "$(entry "$dir" "$sw_file")" ]; then
      problem "$dir/$sw_file" "differs from templates/go-react/$sw_file (copy the template's file over the app's)"
    fi
  fi
done <<< "$tracked"

# 4. the status page copies exactly one template file, the Access check (platform/status/internal/platform/access.go),
# keeping its `package platform`; it must stay byte-identical to the template's. middleware.go and access_dev.go are
# deliberately not copied. Checked only when the status module is tracked. The admin portal (4b) copies the same file.
status_copy="platform/status/internal/platform/access.go"
if grep -q '^platform/status/' <<< "$tracked"; then
  if [ -z "$(entry platform/status/internal/platform access.go)" ]; then
    problem "$status_copy" "missing: the status page carries a copy of $helper/access.go"
  elif [ "$(entry "$helper" access.go)" != "$(entry platform/status/internal/platform access.go)" ]; then
    problem "$status_copy" "differs from $helper/access.go (copy the template's file over it: cp $helper/access.go $status_copy)"
  fi
fi

# 4b. the admin portal (platform/access) copies the same one file, platform/access/internal/platform/access.go. Gated on
# the portal main or anything under internal/platform/ being tracked, so it fails closed when either exists without the
# copy; a CLI-only platform/access passes.
portal_copy="platform/access/internal/platform/access.go"
if grep -qE '^platform/access/(cmd/admin-portal/main\.go|internal/platform/)' <<< "$tracked"; then
  if [ -z "$(entry platform/access/internal/platform access.go)" ]; then
    problem "$portal_copy" "missing: the admin portal carries a copy of $helper/access.go"
  elif [ "$(entry "$helper" access.go)" != "$(entry platform/access/internal/platform access.go)" ]; then
    problem "$portal_copy" "differs from $helper/access.go (copy the template's file over it: cp $helper/access.go $portal_copy)"
  fi
fi

# 5. templates/fastapi-react/web/src/ and templates/node-hono/web/src/ each equal go-react's, file for file. appName.ts is
# the template's own name file; App.test.tsx names the template once, so it is compared after swapping that template's
# name back to go-react's. Each pair is skipped silently when either side has no tracked files.
web_src_tpl="templates/go-react/web/src"
web_src_files="$(files_under "$web_src_tpl")"
for web_pair in "fastapi-react:tmpl""fastapireact" "node-hono:tmpl""nodehono"; do
  web_src_copy="templates/${web_pair%%:*}/web/src"
  web_own_name="${web_pair#*:}"
  web_copy_files="$(files_under "$web_src_copy")"
  [ -n "$web_src_files" ] && [ -n "$web_copy_files" ] || continue
  web_differ=""
  while IFS= read -r f; do
    [ "$f" = appName.ts ] && continue
    if ! grep -qxF -- "$f" <<< "$web_copy_files"; then
      web_differ="$web_differ $f(missing)"
    elif [ "$f" = App.test.tsx ]; then
      want="$(git -C "$root" show ":$web_src_tpl/$f" | git -C "$root" hash-object --stdin)"
      got="$(git -C "$root" show ":$web_src_copy/$f" | sed "s/$web_own_name/$placeholder/g" | git -C "$root" hash-object --stdin)"
      want_mode="$(entry "$web_src_tpl" "$f" | cut -d' ' -f1)"
      got_mode="$(entry "$web_src_copy" "$f" | cut -d' ' -f1)"
      if [ "$want" != "$got" ] || [ "$want_mode" != "$got_mode" ]; then web_differ="$web_differ $f(differs)"; fi
    elif [ "$(entry "$web_src_tpl" "$f")" != "$(entry "$web_src_copy" "$f")" ]; then
      web_differ="$web_differ $f(differs)"
    fi
  done <<< "$web_src_files"
  while IFS= read -r f; do
    [ "$f" = appName.ts ] && continue
    grep -qxF -- "$f" <<< "$web_src_files" || web_differ="$web_differ $f(extra)"
  done <<< "$web_copy_files"
  grep -qxF -- appName.ts <<< "$web_copy_files" || web_differ="$web_differ appName.ts(missing)"
  # the shared service worker (web/public/sw.js) must exist in every present template and match go-react's
  if [ -n "$(entry templates/go-react "$sw_file")" ] || [ -n "$(entry "templates/${web_pair%%:*}" "$sw_file")" ]; then
    if [ -z "$(entry templates/go-react "$sw_file")" ]; then
      web_differ="$web_differ ../$sw_file(source missing)"
    elif [ -z "$(entry "templates/${web_pair%%:*}" "$sw_file")" ]; then
      web_differ="$web_differ ../$sw_file(missing)"
    elif [ "$(entry templates/go-react "$sw_file")" != "$(entry "templates/${web_pair%%:*}" "$sw_file")" ]; then
      web_differ="$web_differ ../$sw_file(differs)"
    fi
  fi
  if [ -n "$web_differ" ]; then
    problem "$web_src_copy" "differs from $web_src_tpl:$web_differ (copy the go-react file over it: cp $web_src_tpl/<file> $web_src_copy/<file>)"
  fi
done

# 6. the Python helper family. templates/fastapi-react/appplatform is the source of truth; templates/flask/appplatform
# (when tracked) and every apps/*/appplatform whose app.yaml says `template: fastapi-react` or `template: flask` must
# equal it by index entry (mode and blob). A missing source is reported only when something needs it (such an app, or a
# tracked flask copy): a Go scaffold's scratch tree holds no fastapi-react and passes trivially.
py_helper="templates/fastapi-react/appplatform"
py_copy="templates/flask/appplatform"
py_files="$(files_under "$py_helper")"
py_fix="copy the fastapi-react directory over the stale one: rm -r <apps/<name>|templates/flask>/appplatform && cp -R $py_helper <apps/<name>|templates/flask>/appplatform"
py_apps=""
while IFS= read -r yaml; do
  [ -n "$yaml" ] || continue
  case "$yaml" in apps/*/app.yaml) ;; *) continue ;; esac
  dir="${yaml%/app.yaml}"
  case "${dir#apps/}" in */*) continue ;; *) ;; esac
  tpl_name="$(top_value "$yaml" template)"
  case "$tpl_name" in fastapi-react | flask) py_apps="$py_apps$dir:$tpl_name"$'\n' ;; *) ;; esac
done <<< "$tracked"
py_flask_tracked=""
[ -z "$(files_under "$py_copy")" ] || py_flask_tracked=1
if [ -n "$py_files" ]; then
  # the helper package is copied unchanged into every app, so it never names a template's own placeholder
  while IFS= read -r f; do
    for ph in "tmpl""fastapireact" "tmpl""flask"; do
      if [[ "$f" == *"$ph"* ]] || grep -qa -- "$ph" "$root/$py_helper/$f"; then
        problem "$py_helper/$f" "names the placeholder app '$ph' (the helper package is copied into every app unchanged)"
      fi
    done
  done <<< "$py_files"
  [ -z "$py_flask_tracked" ] || compare_to "$py_helper" "$py_files" "$py_fix" "$py_copy" "templates/flask template" || true
  while IFS=: read -r dir tpl_name; do
    [ -n "$dir" ] || continue
    compare_to "$py_helper" "$py_files" "$py_fix" "$dir/appplatform" "$tpl_name app" || true
  done <<< "$py_apps"
else
  [ -z "$py_flask_tracked" ] || problem "$py_copy" "is tracked but $py_helper has no tracked files to compare against"
  while IFS=: read -r dir tpl_name; do
    [ -n "$dir" ] || continue
    problem "$dir" "declares template $tpl_name but $py_helper has no tracked files to compare against"
  done <<< "$py_apps"
fi

# template_pair <source dir> <copy dir> <fix> <file>...: template-to-template comparison of the listed files by index
# entry. Skipped silently when either side has none of them tracked (the app-new scratch tree holds only one family's
# templates); when both sides are present every listed file must exist on both and match.
template_pair() {
  local sdir="$1" cdir="$2" fixtext="$3" f s_any="" c_any="" differ=""
  shift 3
  for f in "$@"; do
    [ -z "$(entry "$sdir" "$f")" ] || s_any=1
    [ -z "$(entry "$cdir" "$f")" ] || c_any=1
  done
  [ -n "$s_any" ] && [ -n "$c_any" ] || return 0
  for f in "$@"; do
    if [ -z "$(entry "$sdir" "$f")" ]; then
      differ="$differ $f(source missing)"
    elif [ -z "$(entry "$cdir" "$f")" ]; then
      differ="$differ $f(missing)"
    elif [ "$(entry "$sdir" "$f")" != "$(entry "$cdir" "$f")" ]; then
      differ="$differ $f(differs)"
    fi
  done
  [ -z "$differ" ] || problem "$cdir" "differs from $sdir:$differ ($fixtext)"
}

# 7. the flask static pair: the htmx assets and the app.js node test are go-htmx's, byte for byte (templates only).
template_pair templates/go-htmx/internal/app/static templates/flask/app/static "copy the go-htmx file over it: cp templates/go-htmx/internal/app/static/<file> templates/flask/app/static/<file>" htmx.min.js app.js app.css
template_pair templates/go-htmx/test templates/flask/test "copy the go-htmx file over it: cp templates/go-htmx/test/app_js.test.mjs templates/flask/test/app_js.test.mjs" app_js.test.mjs

# 8. the notifs app-id fixture of both Python templates is go-react's (templates only).
notifs_fix="copy the go-react file over it: cp templates/go-react/internal/platform/testdata/notifs-app-ids.txt <template>/appplatform/testdata/"
template_pair templates/go-react/internal/platform/testdata templates/fastapi-react/appplatform/testdata "$notifs_fix" notifs-app-ids.txt
template_pair templates/go-react/internal/platform/testdata templates/flask/appplatform/testdata "$notifs_fix" notifs-app-ids.txt
template_pair templates/go-react/internal/platform/testdata templates/node-hono/appplatform/testdata "$notifs_fix" notifs-app-ids.txt

# 9b. the Node helper family. templates/node-hono/appplatform (testdata/pki included) is the source of truth for every
# apps/*/appplatform whose app.yaml says `template: node-hono`, compared by index entry (mode and blob). Families key on
# the app.yaml `template:`, never on the directory name, so a Node app is never compared against the Python helper nor a
# Python app against the Node one. A missing source is reported only when such an app is tracked.
node_helper="templates/node-hono/appplatform"
node_files="$(files_under "$node_helper")"
node_fix="copy the node-hono directory over the stale one: rm -r apps/<name>/appplatform && cp -R $node_helper apps/<name>/appplatform"
node_ph="tmpl""nodehono"
node_apps=""
while IFS= read -r yaml; do
  [ -n "$yaml" ] || continue
  case "$yaml" in apps/*/app.yaml) ;; *) continue ;; esac
  dir="${yaml%/app.yaml}"
  case "${dir#apps/}" in */*) continue ;; *) ;; esac
  [ "$(top_value "$yaml" template)" = "node-hono" ] && node_apps="$node_apps$dir"$'\n'
done <<< "$tracked"
if [ -n "$node_files" ]; then
  # the helper package is copied unchanged into every app, so it never names the template's placeholder
  while IFS= read -r f; do
    if [[ "$f" == *"$node_ph"* ]] || grep -qa -- "$node_ph" "$root/$node_helper/$f"; then
      problem "$node_helper/$f" "names the placeholder app '$node_ph' (the helper package is copied into every app unchanged)"
    fi
  done <<< "$node_files"
  while IFS= read -r dir; do
    [ -n "$dir" ] || continue
    compare_to "$node_helper" "$node_files" "$node_fix" "$dir/appplatform" "node-hono app" || true
  done <<< "$node_apps"
else
  while IFS= read -r dir; do
    [ -n "$dir" ] || continue
    problem "$dir" "declares template node-hono but $node_helper has no tracked files to compare against"
  done <<< "$node_apps"
fi

# 9. the golden fragment fixtures (the HTML renders of go-htmx's templ views and their input table) are flask's, byte for
# byte (templates only). The file list is the union of both sides' tracked files, so an extra file on either side is drift.
golden_src="templates/go-htmx/internal/app/testdata/golden"
golden_copy="templates/flask/app/tests/golden"
golden_files="$({ files_under "$golden_src"; files_under "$golden_copy"; } | LC_ALL=C sort -u)"
if [ -n "$golden_files" ]; then
  mapfile -t golden_list <<< "$golden_files"
  template_pair "$golden_src" "$golden_copy" "copy the go-htmx file over it: cp $golden_src/<file> $golden_copy/<file>" "${golden_list[@]}"
fi

if [ "$problems" -ne 0 ]; then
  exit 1
fi
echo "check-template-copies: OK"
