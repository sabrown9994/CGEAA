#!/usr/bin/env bash
#
# publish-plugin.sh — publish the cg-eaa Claude Code plugin into a local clone of the
# cg-internal marketplace (cargurus-eng/cargurus-claude-plugins).
#
# CGEAA is the source of truth. The marketplace copy at plugins/ea/cg-eaa/ is generated
# by this script from a committed git ref (default: main, which must match origin/main)
# and must not be edited by hand. The copy is built with `git archive`, so uncommitted or
# untracked files in this checkout are never published.
#
# What is published:
#   marketplace/cg-eaa/   -> plugins/ea/cg-eaa/        (plugin.json, README.md, CHANGELOG.md)
#   skills/<name>/        -> plugins/ea/cg-eaa/skills/ (team-authored skills in SKILLS below)
#
# The script writes only plugins/ea/cg-eaa/. The marketplace.json entry, the CODEOWNERS
# line and the PR are done by hand in the marketplace clone; the script checks the
# marketplace.json entry and warns when it is missing or out of date.
#
# Usage:
#   scripts/publish-plugin.sh <marketplace-clone>              # publish main
#   scripts/publish-plugin.sh <marketplace-clone> --ref <ref>  # publish another ref (testing only)

set -euo pipefail

PLUGIN_NAME="cg-eaa"
PLUGIN_SUBPATH="plugins/ea/$PLUGIN_NAME"
TEMPLATE_DIR="marketplace/$PLUGIN_NAME"
MARKETPLACE_NAME="cg-internal"
PLACEHOLDER="@SOURCE_COMMIT@"

# Team-authored skills only. Oracle's vendored netsuite-* skills are third-party and go
# through the marketplace's external-plugin review instead; they are not published here.
SKILLS=(salesforce zuora netsuite)

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

log()  { printf '  %s\n' "$*"; }
info() { printf '\n==> %s\n' "$*"; }
warn() { printf 'WARNING: %s\n' "$*" >&2; }
die()  { printf 'error: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<EOF
Usage: scripts/publish-plugin.sh <marketplace-clone> [--ref <git-ref>]

Publishes the $PLUGIN_NAME plugin from CGEAA into <marketplace-clone>/$PLUGIN_SUBPATH.

  <marketplace-clone>  local clone of cargurus-eng/cargurus-claude-plugins
  --ref <git-ref>      CGEAA ref to publish (default: main, checked against origin/main).
                       Any other ref is for local testing only; do not open a PR from it.
EOF
}

# --- arguments ----------------------------------------------------------------
MKT=""
REF="main"
REF_EXPLICIT=0
while [ $# -gt 0 ]; do
  case "$1" in
    --ref)
      [ $# -ge 2 ] && [ -n "$2" ] || die "--ref needs a value"
      REF="$2"; REF_EXPLICIT=1; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    -*) usage >&2; die "unknown option: $1" ;;
    *)
      [ -z "$MKT" ] || die "only one marketplace path may be given"
      MKT="$1"; shift ;;
  esac
done
[ -n "$MKT" ] || { usage >&2; exit 2; }

for cmd in git tar node; do
  command -v "$cmd" >/dev/null 2>&1 || die "$cmd is required"
done

# --- source ref -----------------------------------------------------------------
SHA="$(git -C "$REPO_ROOT" rev-parse --verify --quiet "${REF}^{commit}")" \
  || die "unknown git ref in CGEAA: $REF"

if [ "$REF_EXPLICIT" -eq 0 ]; then
  info "Checking that main matches origin/main"
  git -C "$REPO_ROOT" fetch --quiet origin main || die "could not fetch origin/main"
  ORIGIN_SHA="$(git -C "$REPO_ROOT" rev-parse --verify --quiet "origin/main^{commit}")" \
    || die "origin/main not found"
  [ "$SHA" = "$ORIGIN_SHA" ] \
    || die "local main ($SHA) differs from origin/main ($ORIGIN_SHA): update main first"
  log "main = origin/main = $SHA"
else
  warn "publishing $REF ($SHA), not main. Use this for local testing only; publish main for a PR."
fi

SKILL_PATHS=()
for s in "${SKILLS[@]}"; do SKILL_PATHS+=("skills/$s"); done
for p in "$TEMPLATE_DIR" "${SKILL_PATHS[@]}"; do
  git -C "$REPO_ROOT" cat-file -e "$SHA:$p" 2>/dev/null || die "$p does not exist at $REF ($SHA)"
done

# --- marketplace clone ------------------------------------------------------------
[ -d "$MKT" ] || die "marketplace clone not found: $MKT"
MKT="$(cd "$MKT" && pwd -P)"
MKT_TOP="$(git -C "$MKT" rev-parse --show-toplevel 2>/dev/null)" || MKT_TOP=""
[ -n "$MKT_TOP" ] && [ "$(cd "$MKT_TOP" && pwd -P)" = "$MKT" ] \
  || die "$MKT is not the root of a git clone; the safety checks need git"
MKT_BRANCH="$(git -C "$MKT" symbolic-ref --quiet --short HEAD 2>/dev/null)" || MKT_BRANCH=""
case "$MKT_BRANCH" in
  main|master) die "the marketplace clone is on $MKT_BRANCH: check out a feature branch for the PR first" ;;
esac
MKT_JSON="$MKT/.claude-plugin/marketplace.json"
[ -f "$MKT_JSON" ] || die "$MKT is not a marketplace clone (no .claude-plugin/marketplace.json)"
MKT_NAME="$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).name || "")' "$MKT_JSON")" \
  || die "could not read $MKT_JSON"
[ "$MKT_NAME" = "$MARKETPLACE_NAME" ] \
  || die "$MKT is marketplace '$MKT_NAME', expected '$MARKETPLACE_NAME'"

DEST="$MKT/$PLUGIN_SUBPATH"
if [ -e "$DEST" ] || [ -L "$DEST" ]; then
  [ -d "$DEST" ] && [ ! -L "$DEST" ] || die "refusing to replace $DEST: not a directory"
  DEST_NAME="$(node -e 'try { console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).name || "") } catch (e) { console.log("") }' "$DEST/.claude-plugin/plugin.json")"
  [ "$DEST_NAME" = "$PLUGIN_NAME" ] \
    || die "refusing to replace $DEST: it is not a $PLUGIN_NAME plugin directory"
fi
# --ignored: an ignored file under the destination would otherwise be deleted silently.
DIRTY="$(git -C "$MKT" status --porcelain --ignored -- "$PLUGIN_SUBPATH")" \
  || die "git status failed in $MKT"
if [ -n "$DIRTY" ]; then
  die "uncommitted, untracked or ignored files under $PLUGIN_SUBPATH in the marketplace clone (an earlier publish not yet committed?); commit them, or remove the directory with rm -rf if they are disposable output, then rerun"
fi

# --- build ------------------------------------------------------------------------
info "Building $PLUGIN_NAME from CGEAA $REF ($SHA)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/src" "$TMP/stage/skills"

git -C "$REPO_ROOT" archive --format=tar "$SHA" -- "$TEMPLATE_DIR" "${SKILL_PATHS[@]}" \
  | tar -x -C "$TMP/src"

cp -R "$TMP/src/$TEMPLATE_DIR/." "$TMP/stage/"
for s in "${SKILLS[@]}"; do
  cp -R "$TMP/src/skills/$s" "$TMP/stage/skills/$s"
  log "skills/$s"
done

PLUGIN_JSON="$TMP/stage/.claude-plugin/plugin.json"
[ -f "$PLUGIN_JSON" ] || die "$TEMPLATE_DIR/.claude-plugin/plugin.json missing at $REF"
read -r BUILT_NAME VERSION < <(node -e '
  const p = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  console.log((p.name || "-") + " " + (p.version || "-"));' "$PLUGIN_JSON") \
  || die "could not parse $TEMPLATE_DIR/.claude-plugin/plugin.json"
[ "$BUILT_NAME" = "$PLUGIN_NAME" ] || die "plugin.json name is '$BUILT_NAME', expected '$PLUGIN_NAME'"
[ "$VERSION" != "-" ] || die "plugin.json has no version"

# Record the source commit in the README so the copy says exactly where it came from.
README="$TMP/stage/README.md"
[ -f "$README" ] || die "$TEMPLATE_DIR/README.md missing at $REF"
grep -qF "$PLACEHOLDER" "$README" || die "$TEMPLATE_DIR/README.md has no $PLACEHOLDER placeholder"
README_TEXT="$(cat "$README"; printf x)"   # the trailing x keeps the file's trailing newlines
README_TEXT="${README_TEXT%x}"
printf '%s' "${README_TEXT//"$PLACEHOLDER"/$SHA}" > "$README"

# --- install ----------------------------------------------------------------------
rm -rf "$DEST"
mkdir -p "$(dirname "$DEST")"
mv "$TMP/stage" "$DEST"
info "Published $PLUGIN_NAME $VERSION to $DEST"

# --- marketplace.json entry check ---------------------------------------------------
ENTRY_STATUS="$(node -e '
  const [file, name, version, source] = process.argv.slice(1);
  const m = JSON.parse(require("fs").readFileSync(file, "utf8"));
  const e = (m.plugins || []).find(p => p.name === name);
  if (!e) { console.log("missing"); process.exit(0); }
  const problems = [];
  if (e.version !== version) problems.push(`version is ${e.version || "unset"}, plugin.json is ${version}`);
  if (e.source !== source) problems.push(`source is ${e.source || "unset"}, expected ${source}`);
  console.log(problems.length ? problems.join("; ") : "ok");
' "$MKT_JSON" "$PLUGIN_NAME" "$VERSION" "./$PLUGIN_SUBPATH")"

case "$ENTRY_STATUS" in
  ok)      log "marketplace.json entry matches ($VERSION)" ;;
  missing) warn "marketplace.json has no $PLUGIN_NAME entry: add one (name, source ./$PLUGIN_SUBPATH, version $VERSION, category, tags)" ;;
  *)       warn "marketplace.json $PLUGIN_NAME entry: $ENTRY_STATUS" ;;
esac

info "Next steps (in $MKT)"
log "git status -- $PLUGIN_SUBPATH .claude-plugin/marketplace.json"
log "run the validators listed in the marketplace README, then open a PR"
log "PR description: published from CGEAA $REF @ $SHA"
