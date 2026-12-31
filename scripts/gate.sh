#!/usr/bin/env bash
# Hold every extension package to swamp's A grade. With --publish, push each
# package whose version is not yet published and wait for the registry's grade.
#
#   scripts/gate.sh [--publish] [<package-dir>...]   (default: every packages/*/)
#
# GATE_BASE (optional): a commit to diff against. A package whose version is
# already published but whose files changed since GATE_BASE fails.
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
base=${GATE_BASE:-}

failures=()
to_publish=()
fail() {
  failures+=("$1")
  echo "FAIL $1: $2" >&2
}
field() { sed -n -E "s/^$1:[[:space:]]*\"?([^\"[:space:]]+)\"?[[:space:]]*\$/\\1/p" "$2"; }

for pkg in "$@"; do
  pkg=${pkg%/}
  m=$pkg/manifest.yaml
  if [[ ! -f $m ]]; then
    fail "$pkg" "no manifest.yaml"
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

  version=$(field version "$m")
  published=$(swamp extension version --manifest "$m" --json | jq -r '.currentPublished // ""')
  if [[ $version == "$published" ]]; then
    # A published version can't be re-pushed, so the dry run's registry checks would only report version-exists.
    if [[ -n $base ]] && git -C "$root" rev-parse -q --verify "$base^{commit}" >/dev/null &&
      ! git -C "$root" diff --quiet "$base" -- "$pkg"; then
      fail "$pkg" "changed since $base, but $version is already published: bump the manifest version"
    fi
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
if ! $publish || ((${#to_publish[@]} == 0)); then
  exit 0
fi

for pkg in "${to_publish[@]}"; do
  m=$pkg/manifest.yaml
  name=$(field name "$m")
  version=$(field version "$m")
  swamp extension push "$m" --yes --json >/dev/null
  # The registry scores asynchronously and verifies the repository after publish: wait up to 10 minutes for an A.
  grade=pending
  for _ in $(seq 40); do
    info=$(swamp extension info "$name" --json)
    if [[ $(jq -r .latestVersion <<<"$info") == "$version" ]]; then
      grade=$(jq -r '.score.grade // "pending"' <<<"$info")
      [[ $grade == A ]] && break
    fi
    sleep 15
  done
  if [[ $grade != A ]]; then
    echo "FAIL $pkg: registry grade for $name@$version is $grade, want A" >&2
    exit 1
  fi
  echo "published $name@$version, registry grade A"
done
