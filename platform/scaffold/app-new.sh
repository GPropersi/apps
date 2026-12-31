#!/usr/bin/env bash
# app-new.sh: scaffold apps/<name>/ from a template under templates/. Offline: no network, ssh or `platform new-db`
# call, and no git against the real repository (git runs only inside a throwaway scratch work tree).
#
#   platform/scaffold/app-new.sh NAME --purpose "<one line>" [--template T] [--owner O] [--display-name D]
#   make app-new NAME=<name> PURPOSE="<one line>" [TEMPLATE=go-react|go-htmx|fastapi-react|flask|node-hono] [OWNER=gpropersi] [DISPLAY_NAME="<text>"]
#
# Every new app gets a permanent random `notifs_id` (10 characters, ^[a-z][a-z0-9]{9}$, regenerated on a collision with
# any existing app's id) whether or not it will use notifications, and a `display_name` (default: NAME).
#
# Exit 0: apps/<name>/ was created. Exit 1: refused or failed; apps/ is exactly as before. Exit 2: usage.
#
# Steps (each failure removes everything this script made, by an EXIT trap):
#   1. validate NAME (the registry validator: name rule, reserved-names.txt, Postgres identifier rule), refuse an
#      existing apps/<name>/ or a name (or Postgres identifier) already declared by any apps/*/app.yaml;
#   2. TEMPLATE must be a directory under templates/ holding an app.yaml;
#   3. copy the template into a temp dir under apps/, replace the placeholder app name (the Go package identifier
#      becomes app_<name with - as _>, so a name such as `go` or `map` never collides with a Go keyword; a Python
#      template's pyproject.toml and uv.lock root package carry the PEP 503 normalised name), write owner and purpose
#      into app.yaml, and check that no placeholder is left;
#   4. build a scratch git work tree (outside the repo) holding only the new app and the template, `git add` it, and run
#      validate-app-yaml.sh, check-apps.sh, check-template-copies.sh, check-python.sh and check-node.sh against it (those
#      read only tracked files, so an untracked scaffold would pass vacuously; check-python.sh and check-node.sh skip a
#      tree with no pyproject.toml or package.json, so Go scaffolds are unaffected). The source-of-truth template of the
#      scaffolded template's family is copied in too (go-react for go-*, fastapi-react for fastapi-react and flask,
#      node-hono for itself plus go-react for its web pair; any other template is refused): it holds the helper package
#      that check-template-copies.sh compares against;
#   5. rename the temp dir to apps/<name>/, then append `apps/<name>/<rel> <rule>` to platform/lint/hygiene-allow.txt for
#      every `templates/<template>/<rel> <rule>` line there (the only file besides apps/<name>/ this script edits).
set -uo pipefail

# The scratch work tree must not inherit the caller's git environment (a hook or `git rebase --exec` would point git at
# the REAL repository) or the user's git config (excludes, hooks, templates change what `git add` tracks).
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_COMMON_DIR GIT_NAMESPACE GIT_ALTERNATE_OBJECT_DIRECTORIES
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1

here="$(cd "$(dirname "$0")" && pwd)"
# SC1091: sourced by relative path.
# shellcheck source=../lib/yaml-subset.sh disable=SC1091
. "$here/../lib/yaml-subset.sh"
repo="$(cd "$here/../.." && pwd)"
apps="$repo/apps"
templates="$repo/templates"
placeholder=""   # set from the chosen template once it is validated: "tmpl" + the template name without hyphens
left_re=""       # the case-insensitive leftover regex for that placeholder

die() { echo "app-new: $*" >&2; exit 1; }
usage() {
  echo "usage: app-new.sh NAME --purpose \"<one line>\" [--template T] [--owner O] [--display-name D]" >&2
  exit 2
}

name=""
template="go-react"
owner="gpropersi"
purpose=""
display_name=""
have_purpose=0
while [ $# -gt 0 ]; do
  case "$1" in
    --template) [ $# -ge 2 ] || usage; template="$2"; shift 2 ;;
    --owner) [ $# -ge 2 ] || usage; owner="$2"; shift 2 ;;
    --purpose) [ $# -ge 2 ] || usage; purpose="$2"; have_purpose=1; shift 2 ;;
    --display-name) [ $# -ge 2 ] || usage; display_name="$2"; shift 2 ;;
    -h | --help) sed -n '2,33p' "$0"; exit 0 ;;
    -*) echo "app-new: unknown argument: $1" >&2; usage ;;
    *) [ -z "$name" ] || usage; name="$1"; shift ;;
  esac
done
[ -n "$name" ] || { echo "app-new: NAME is required" >&2; usage; }
if [ "$have_purpose" -ne 1 ] || [[ "$purpose" =~ ^[[:space:]]*$ ]]; then
  echo "app-new: --purpose (PURPOSE=) is required: one line saying what the app is for" >&2
  usage
fi
[ -n "$display_name" ] || display_name="$name"
case "$purpose$owner$display_name" in
  *$'\n'* | *$'\r'*) die "owner, purpose and display name must be a single line" ;;
  *) ;;
esac
# owner and purpose are written as plain YAML scalars: no control characters, no leading YAML syntax character, and no
# ": " or " #" inside (the registry validator is the second guard).
for v in "$owner" "$purpose"; do
  if [[ "$v" =~ [[:cntrl:]] ]]; then die "owner and purpose must not contain control characters"; fi
  case "$v" in
    [\"\'\[\]\{\}\&\*\!\|\>%@\`#?:,-]* | *": "* | *" #"* | *":")
      die "owner and purpose must be plain text: no leading YAML syntax character (one of \" ' [ ] { } & * ! | > % @ \` # ? : , -) and no ': ' or ' #' inside" ;;
    *) ;;
  esac
done

tmpapp=""
scratch=""
pre=""
claimed=""
cleanup() {
  local rc=$?
  [ -z "$claimed" ] || rmdir -- "$claimed" 2> /dev/null
  [ -z "$tmpapp" ] || rm -rf -- "$tmpapp"
  [ -z "$scratch" ] || rm -rf -- "$scratch"
  [ -z "$pre" ] || rm -rf -- "$pre"
  return "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

# ---- 1. the name ----
[[ "$name" =~ ^[A-Za-z0-9_-]+$ ]] || die "name '$name' must match ^[a-z][a-z0-9-]{1,30}\$ (lowercase letters, digits, hyphens)"
# No template's placeholder (nor a hyphenated variant of it) may be a name: built from the directory name of every
# templates/*/ holding an app.yaml, the same names --template accepts and the placeholders are derived from.
for d in "$templates"/*/; do
  [ -f "${d}app.yaml" ] || continue
  tname="$(basename "$d")"
  name_re="tmpl-?${tname//-/-?}"
  if [[ "$name" =~ $name_re ]]; then
    die "name '$name' must not contain the template placeholder 'tmpl${tname//-/}'"
  fi
done

# stub_yaml <dir> <template>: a minimal app.yaml for the registry validator, so the name, owner and purpose rules
# are the validator's own and not copies of its regexes.
stub_yaml() {
  mkdir -p -- "$1"
  {
    printf 'schema_version: 1\nname: %s\nowner: %s\npurpose: %s\ntemplate: %s\nmemory_cap: 64m\nport: 8080\ndisplay_name: %s\n' \
      "$name" "$owner" "$purpose" "$2" "$display_name"
  } > "$1/app.yaml"
}

pre="$(mktemp -d)" || die "cannot create a temp directory"
stub_yaml "$pre/$name" "go-react"
"$here/../registry/validate-app-yaml.sh" "$pre/$name/app.yaml" > "$pre/out.txt" 2>&1 || {
  while IFS= read -r line; do
    line="${line//"$pre/$name/app.yaml: "/}"
    printf 'app-new: refused: %s\n' "$line" >&2
  done < "$pre/out.txt"
  exit 1
}

[ ! -e "$apps/$name" ] && [ ! -L "$apps/$name" ] || die "refused: apps/$name/ already exists"
pg_name="${name//-/_}"
existing_ids=" "
if [ -d "$apps" ]; then
  for yaml in "$apps"/*/app.yaml; do
    [ -f "$yaml" ] || continue
    existing="$(awk '/^name:/ { sub(/^name:[ \t]*/, ""); sub(/[ \t]+$/, ""); gsub(/^["\047]|["\047]$/, ""); print; exit }' "$yaml")"
    [ -n "$existing" ] || continue
    if [ "$existing" = "$name" ] || [ "${existing//-/_}" = "$pg_name" ]; then
      die "refused: the name '$name' (Postgres identifier '$pg_name') is already declared by ${yaml#"$repo"/}"
    fi
    # A name an app used before a rename stays reserved for that app, and its notifs_id stays taken.
    flat_existing="$(mktemp)" || die "cannot create a temp file"
    if ys_flatten < "$yaml" > "$flat_existing" 2> /dev/null; then
      if ys_list "$flat_existing" previous_names | grep -qxF -- "$name"; then
        rm -f "$flat_existing"
        die "refused: the name '$name' is a previous name of '$existing' (${yaml#"$repo"/})"
      fi
      existing_ids="$existing_ids$(ys_get "$flat_existing" notifs_id) "
    fi
    rm -f "$flat_existing"
  done
fi

# new_notifs_id: a random ^[a-z][a-z0-9]{9}$ id not already taken by an app. APP_NEW_ID_CANDIDATES (a space-separated
# list consumed first, honoured only with APP_NEW_TEST=1) is the test seam that forces a collision; whatever it yields is validated like a random one.
candidates=""
[ "${APP_NEW_TEST-}" = "1" ] && candidates="${APP_NEW_ID_CANDIDATES-}" # the seam is inert unless a test opts in
new_notifs_id() {
  local id first rest
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    if [ -n "$candidates" ]; then
      id="${candidates%% *}"
      case "$candidates" in *" "*) candidates="${candidates#* }" ;; *) candidates="" ;; esac
    else
      first="$(head -c 512 /dev/urandom | LC_ALL=C tr -dc '[:lower:]')"
      rest="$(head -c 1024 /dev/urandom | LC_ALL=C tr -dc 'a-z0-9')"
      id="${first:0:1}${rest:0:9}"
    fi
    [[ "$id" =~ ^[a-z][a-z0-9]{9}$ ]] || continue
    case "$existing_ids" in *" $id "*) continue ;; *) ;; esac
    printf '%s\n' "$id"
    return 0
  done
  return 1
}
notifs_id="$(new_notifs_id)" || die "could not generate a free notifs_id"

# ---- 2. the template ----
available=""
for d in "$templates"/*/; do
  [ -f "${d}app.yaml" ] && available="$available${available:+, }$(basename "$d")"
done
[[ "$template" =~ ^[a-z][a-z0-9-]*$ ]] && [ -f "$templates/$template/app.yaml" ] \
  || die "refused: template '$template' is not available yet (available: ${available:-none})"
tpl="${template//-/}"
placeholder="tmpl""$tpl" # split string: the literal placeholder never appears whole in this script
left_re="tmpl.?${template//-/.?}"

# ---- 3. copy and substitute ----
mkdir -p -- "$apps" || die "cannot create $apps"
tmpapp="$(mktemp -d "$apps/.app-new.XXXXXX")" || die "cannot create a temp directory under apps/"

# copy_tree <src> <dest>: the template without build output or installed packages.
copy_tree() {
  tar -C "$1" --exclude=node_modules --exclude=./web/dist --exclude=./dist --exclude=./.dev --exclude=.git --exclude=.venv --exclude=__pycache__ -cf - . | tar -C "$2" -xf -
}
copy_tree "$templates/$template" "$tmpapp" || die "copying templates/$template failed"
if links="$(find "$tmpapp" -type l)" && [ -n "$links" ]; then
  die "refused: templates/$template contains symlinks: ${links//"$tmpapp"\//}"
fi
if names="$(find "$tmpapp" -name '*
*')" && [ -n "$names" ]; then
  die "refused: templates/$template contains a path with a newline"
fi

ident="app_${name//-/_}"
# Python templates: the project name in pyproject.toml and the root package of uv.lock is the PEP 503 normalised name
# (lowercase, runs of - _ . as one -), which is what `uv lock --check` compares. It is written before the generic pass,
# which then rewrites every other occurrence (app.yaml, display name) with the plain name.
pyname="$(printf '%s' "$name" | tr '[:upper:]' '[:lower:]' | sed -E 's/[-_.]+/-/g')"
for f in "$tmpapp/pyproject.toml" "$tmpapp/uv.lock"; do
  [ -f "$f" ] || continue
  sed -i -e "s#$placeholder#$pyname#g" "$f" || die "rewriting ${f#"$tmpapp"/} failed"
done
# Go files: the module path keeps the hyphenated name, every other use of the placeholder is a Go identifier.
while IFS= read -r -d '' f; do
  sed -i -e "s#apps/apps/$placeholder#apps/apps/$name#g" -e "s#$placeholder#$ident#g" "$f" || die "rewriting $f failed"
done < <(grep -rIlZ --include='*.go' -- "$placeholder" "$tmpapp")
while IFS= read -r -d '' f; do
  case "$f" in *.go) continue ;; *) ;; esac
  sed -i -e "s#$placeholder#$name#g" "$f" || die "rewriting $f failed"
done < <(grep -rIlZ -- "$placeholder" "$tmpapp")
# File and directory names (none today; kept so a future template cannot leave one behind). Deepest first.
while IFS= read -r p; do
  [ -n "$p" ] || continue
  mv -- "$p" "$(dirname "$p")/$(basename "$p" | sed "s#$placeholder#$name#g")" || die "renaming $p failed"
done < <(find "$tmpapp" -depth -name "*$placeholder*")

# owner and purpose; the values travel through the environment so no character in them is shell or sed syntax.
OWNER_V="$owner" PURPOSE_V="$purpose" ID_V="$notifs_id" DISPLAY_V="$display_name" awk '
  /^owner:/ { print "owner: " ENVIRON["OWNER_V"]; o++; next }
  /^purpose:/ { print "purpose: " ENVIRON["PURPOSE_V"]; p++; next }
  /^notifs_id:/ { print "notifs_id: " ENVIRON["ID_V"]; n++; next }
  /^display_name:/ { print "display_name: " ENVIRON["DISPLAY_V"]; d++; next }
  { print }
  END { exit (o == 1 && p == 1 && n == 1 && d == 1) ? 0 : 1 }' "$tmpapp/app.yaml" > "$tmpapp/app.yaml.new" \
  || die "the template's app.yaml must carry exactly one owner:, purpose:, notifs_id: and display_name: line"
mv -- "$tmpapp/app.yaml.new" "$tmpapp/app.yaml" || die "writing app.yaml failed"

# No placeholder may survive in any file (binary files included) or path, in any case or spacing variant.
grep_rc=0
left="$(grep -rilE -- "$left_re" "$tmpapp")" || grep_rc=$?
[ "$grep_rc" -le 1 ] || die "scanning for leftover placeholders failed"
if [ -n "$left" ]; then
  die "refused: the placeholder '$placeholder' is still present in: ${left//"$tmpapp"\//}"
fi
if left="$(find "$tmpapp" -iname "*${left_re//.\?/*}*")" && [ -n "$left" ]; then
  die "refused: a path still carries the placeholder '$placeholder': ${left//"$tmpapp"\//}"
fi
# Node templates: both lockfiles carry the project name at the top level and under packages[""]; every one must have
# been rewritten (the app's name, and <name>-web for the web project).
if [ -f "$tmpapp/package.json" ]; then
  command -v jq > /dev/null 2>&1 || die "jq is required to check a Node scaffold's lockfiles"
  for lk in package-lock.json web/package-lock.json; do
    [ -f "$tmpapp/$lk" ] || die "refused: $lk is missing from the Node scaffold"
    want="$name"
    [ "$lk" = "package-lock.json" ] || want="$name-web"
    if ! lk_names="$(jq -er '[.name, .packages[""].name] | map(select(. != null)) | join(" ")' "$tmpapp/$lk" 2> /dev/null)"; then
      die "refused: $lk is not valid JSON with a packages[\"\"] entry"
    fi
    [ "$lk_names" = "$want $want" ] || die "refused: $lk names are '$lk_names', want '$want $want' (top level and packages[\"\"])"
  done
fi

# ---- 4. the same checks `make lint` runs, on a scratch git work tree ----
scratch="$(mktemp -d)" || die "cannot create a scratch directory"
mkdir -p "$scratch/apps/$name" "$scratch/templates/$template" || die "cannot create the scratch tree"
copy_tree "$tmpapp" "$scratch/apps/$name" || die "copying into the scratch tree failed"
copy_tree "$templates/$template" "$scratch/templates/$template" || die "copying the template into the scratch tree failed"
# Each family has one source-of-truth template for its helper package, and check-template-copies.sh compares against it:
# go-react for the Go templates, fastapi-react for fastapi-react and flask. A template in no known family is refused
# (fail closed) rather than compared against nothing.
case "$template" in
  go-*) family_src="go-react" ;;
  fastapi-react | flask) family_src="fastapi-react" ;;
  node-hono) family_src="node-hono" ;;
  *) die "refused: template '$template' belongs to no known helper family (go-*, fastapi-react, flask, node-hono), so its helper copy cannot be checked" ;;
esac
# node-hono's web/src pair is compared against go-react's, so a node-hono scaffold's scratch tree carries go-react too.
if [ "$template" = "node-hono" ]; then
  [ -d "$templates/go-react" ] || die "refused: templates/go-react is missing, so node-hono's web/src pair has no source to be compared against"
  mkdir -p "$scratch/templates/go-react" || die "cannot create the scratch tree"
  copy_tree "$templates/go-react" "$scratch/templates/go-react" || die "copying templates/go-react into the scratch tree failed"
fi
if [ "$template" != "$family_src" ] && [ -d "$templates/$family_src" ]; then
  mkdir -p "$scratch/templates/$family_src" || die "cannot create the scratch tree"
  copy_tree "$templates/$family_src" "$scratch/templates/$family_src" || die "copying templates/$family_src into the scratch tree failed"
fi
git -C "$scratch" init -q || die "git init in the scratch tree failed"
git -C "$scratch" add -A || die "git add in the scratch tree failed"

problems=0
run_check() { # <label> <cmd...>
  local label="$1" out
  shift
  if out="$("$@" 2>&1)"; then return 0; fi
  problems=$((problems + 1))
  while IFS= read -r line; do
    printf 'app-new: refused (%s): %s\n' "$label" "${line//"$scratch"\//}" >&2
  done <<< "$out"
}
run_check "app.yaml" "$here/../registry/validate-app-yaml.sh" "$scratch/apps/$name/app.yaml"
run_check "per-app contract" "$here/../lint/check-apps.sh" --root "$scratch"
run_check "helper copies" "$here/../lint/check-template-copies.sh" --root "$scratch"
run_check "check-python" "$here/../lint/check-python.sh" --root "$scratch"
run_check "node pins" "$here/../lint/check-node.sh" --root "$scratch"
[ "$problems" -eq 0 ] || die "nothing was created (apps/ is unchanged)"

# ---- 5. rename into place ----
chmod 755 "$tmpapp" || die "chmod of the new app directory failed"
# Claim the name first (mkdir fails when it exists, even if it appeared after the earlier check), then rename onto the
# empty claimed directory: rename(2) onto an empty directory is atomic and never nests the temp dir inside.
mkdir -- "$apps/$name" || die "refused: apps/$name/ appeared meanwhile (another app-new run?)"
claimed="$apps/$name"
mv -T -- "$tmpapp" "$apps/$name" || die "renaming into apps/$name failed"
tmpapp=""
claimed=""

# A template file the public-hygiene check allowlists (a `templates/<template>/<rel> <rule>` line of hygiene-allow.txt)
# is allowlisted for the new app's copy too: append `apps/<name>/<rel> <rule>`, skipping exact duplicates.
allow_file="$repo/platform/lint/hygiene-allow.txt"
allow_added=0
if [ -f "$allow_file" ]; then
  allow_new="$(mktemp)" || die "cannot create a temp file"
  # shellcheck disable=SC2094 # the loop only reads $allow_file (grep); it appends to $allow_new alone
  while IFS= read -r allow_line; do
    case "$allow_line" in "templates/$template/"*) ;; *) continue ;; esac
    allow_rest="${allow_line#"templates/$template/"}"
    allow_entry="apps/$name/$allow_rest"
    grep -qxF -- "$allow_entry" "$allow_file" "$allow_new" && continue
    printf '%s\n' "$allow_entry" >> "$allow_new"
  done < "$allow_file"
  if [ -s "$allow_new" ]; then
    # keep the file newline-terminated before appending
    if [ -n "$(tail -c 1 "$allow_file")" ]; then printf '\n' >> "$allow_file"; fi
    cat "$allow_new" >> "$allow_file"
    allow_added=1
  fi
  rm -f "$allow_new"
fi
git_add="apps/$name"
[ "$allow_added" -eq 0 ] || git_add="apps/$name platform/lint/hygiene-allow.txt"

cat << EOF
app-new: created apps/$name/ from templates/$template (owner $owner, display name '$display_name', notifs_id $notifs_id).
The notifs_id is permanent: never edit it (make lint refuses a change). It is the hub id apps_$notifs_id if the app ever sets notifs: true.
Next steps:
  1. make test-app APP=$name                 run the new app's own tests
  2. git add $git_add && make lint        the lints read tracked files only
  3. open a PR; CI creates the database and Redis ACL on the first deploy (app-new never calls platform new-db)
  4. once per host: create /etc/platform/access.env with the Access team domain and audience tag (see
     templates/$template/README.md); an app without them refuses to start
EOF
