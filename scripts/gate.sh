#!/usr/bin/env bash
# Hold every extension package to swamp's A grade.
#
#   scripts/gate.sh [--publish] [<package-dir>...]   (default: every packages/*/)
#
# A package whose version is already published must match the tag
# <dir>/v<version> on the commit that published it; any change since needs a
# version bump. With --publish (CI on main only), push each unpublished
# package, tag the commit, and require the registry's grade A for every
# package's published version.
set -euo pipefail

publish=false
if [[ ${1:-} == --publish ]]; then
  publish=true
  shift
fi
root=$(cd "$(dirname "$0")/.." && pwd)
if (($# == 0)); then
  shopt -s nullglob
  set -- "$root"/packages/*/
  shopt -u nullglob
  if (($# == 0)); then
    echo "no packages under $root/packages"
    exit 0
  fi
fi
export SWAMP_REPO_DIR=$root
export SWAMP_EXTENSION_REVIEW_DIR=${SWAMP_EXTENSION_REVIEW_DIR:-$root/.swamp-reviews}
# doctor exits 1 on findings the gate doesn't need (a fresh clone lacks pulled extensions); only denoPath matters.
deno=$(swamp doctor extensions --json | jq -r '.denoPath // empty') || true
if [[ ! -x $deno ]]; then
  echo "swamp doctor extensions gave no runnable denoPath (got '$deno')" >&2
  exit 1
fi

failures=()
to_publish=()
to_confirm=()
declare -A names versions tags
fail() {
  failures+=("$1")
  echo "FAIL $1: $2" >&2
}

for pkg in "$@"; do
  pkg=${pkg%/}
  m=$pkg/manifest.yaml
  if [[ ! -f $m ]]; then
    fail "$pkg" "no manifest.yaml"
    continue
  fi
  version=$(sed -n -E 's/^version:[[:space:]]*"?([^"[:space:]]+)"?[[:space:]]*$/\1/p' "$m")
  if [[ ! $version =~ ^[0-9]{4}\.[0-9]{2}\.[0-9]{2}\.[0-9]+$ ]]; then
    fail "$pkg" "can't read a CalVer version from $m (got '$version'); write it as version: \"YYYY.MM.DD.N\" with nothing after it"
    continue
  fi

  "$deno" check --no-lock --quiet "$pkg/extensions" || fail "$pkg" "deno check failed"
  "$deno" test --no-lock --quiet "$pkg/extensions" ||
    fail "$pkg" "deno test failed (each source file needs a sibling _test.ts)"

  # quality exits non-zero only when fmt or lint would block a push; the grade is in the JSON either way.
  q=$(swamp extension quality "$m" --json) || fail "$pkg" "fmt or lint blocks a push: run swamp extension fmt $m"
  # Before publish the public repository's 2 points are provisional; ifProvisionalEarned is the registry's grade once it verifies them.
  grade=$(jq -r '(.ifProvisionalEarned // .).grade // "none"' <<<"$q")
  if [[ $grade != A ]]; then
    fail "$pkg" "grade $grade, want A; not earned: $(jq -c '[.factors[]? | select(.status != "earned" and .status != "provisional") | .id]' <<<"$q")"
  fi

  # Deno tests can pass while the bundle swamp publishes crashes on load, so import each packaged bundle.
  tarball=$root/.swamp/cache/packages/$(jq -r '.cacheHash // "none"' <<<"$q")/extension.tar.gz
  if [[ ! -f $tarball ]]; then
    fail "$pkg" "quality left no packaged tarball at $tarball"
  else
    unpacked=$(mktemp -d)
    tar -xzf "$tarball" -C "$unpacked"
    for bundle in "$unpacked"/extension/*bundles/*.js; do
      [[ -f $bundle ]] || continue
      # Bundles read zod from a global that swamp sets.
      if ! err=$(NO_COLOR=1 "$deno" eval --no-lock "globalThis.__swamp_zod = await import('npm:zod@4'); await import('file://$bundle');" 2>&1 >/dev/null); then
        fail "$pkg" "bundle ${bundle##*/} fails to load: $(grep -m1 Error <<<"$err")"
      fi
    done
    rm -rf "$unpacked"
  fi

  v=$(swamp extension version --manifest "$m" --json)
  names[$pkg]=$(jq -r '.extensionName // ""' <<<"$v")
  if [[ -z ${names[$pkg]} ]]; then
    fail "$pkg" "swamp extension version gave no extensionName for $m"
    continue
  fi
  versions[$pkg]=$version
  tags[$pkg]=${pkg##*/}/v$version
  if [[ $(jq -r '.currentPublished // ""' <<<"$v") == "$version" ]]; then
    # A published version can't be re-pushed, so the dry run's registry checks would only report version-exists.
    tag=${tags[$pkg]}
    if ! git -C "$root" rev-parse -q --verify "refs/tags/$tag^{commit}" >/dev/null; then
      fail "$pkg" "$version is published but tag $tag is missing: tag the commit that published it"
    elif ! git -C "$root" diff --quiet "refs/tags/$tag" -- "$pkg"; then
      fail "$pkg" "changed since $tag, but $version is already published: bump the manifest version"
    fi
    to_confirm+=("$pkg")
    continue
  fi

  # A failed registry check exits non-zero with the same status, so check both.
  rc=0
  d=$(swamp extension push "$m" --dry-run --json) || rc=$?
  if ((rc != 0)) || ! jq -e '.status == "dry_run" and (.unresolvedWarnings | length) == 0' <<<"$d" >/dev/null; then
    fail "$pkg" "dry run (exit $rc): $(jq -c '{status, errors, unresolved: [.unresolvedWarnings[]?.ruleId], failedChecks: [.registryChecks[]? | select(.status == "failed") | .name]}' <<<"$d" 2>/dev/null || echo "$d")"
  fi
  to_publish+=("$pkg")
done

if ((${#failures[@]})); then
  echo "${#failures[@]} failure(s); see the FAIL lines above" >&2
  exit 1
fi
echo "gate passed: $*"
$publish || exit 0

head=$(git -C "$root" rev-parse HEAD)
for pkg in "${to_publish[@]}"; do
  swamp extension push "$pkg/manifest.yaml" --yes --json >/dev/null
  # Tag right after the push so a re-run knows this commit is what was published.
  gh api "repos/${GITHUB_REPOSITORY:?--publish runs in CI}/git/refs" -f ref="refs/tags/${tags[$pkg]}" -f sha="$head" >/dev/null
  echo "published ${names[$pkg]}@${versions[$pkg]}, tagged ${tags[$pkg]}"
  to_confirm+=("$pkg")
done

# The registry scores asynchronously and verifies the repository after publish, so a
# re-run checks already-published versions too: wait up to 10 minutes for every A.
declare -A grades
deadline=$((SECONDS + 600))
pending=("${to_confirm[@]}")
while ((${#pending[@]})); do
  waiting=()
  for pkg in "${pending[@]}"; do
    grades[$pkg]=pending
    # A failed lookup is retried, not fatal.
    if info=$(swamp extension info "${names[$pkg]}" --json 2>/dev/null) &&
      [[ $(jq -r .latestVersion <<<"$info") == "${versions[$pkg]}" ]]; then
      grades[$pkg]=$(jq -r '.score.grade // "pending"' <<<"$info")
    fi
    if [[ ${grades[$pkg]} == A ]]; then
      echo "registry grade A: ${names[$pkg]}@${versions[$pkg]}"
    else
      waiting+=("$pkg")
    fi
  done
  pending=("${waiting[@]}")
  ((${#pending[@]})) || break
  if ((SECONDS >= deadline)); then
    for pkg in "${pending[@]}"; do
      echo "FAIL $pkg: registry grade for ${names[$pkg]}@${versions[$pkg]} is ${grades[$pkg]}, want A" >&2
    done
    exit 1
  fi
  sleep 15
done
