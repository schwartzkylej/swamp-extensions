#!/usr/bin/env bash
# CI only: install the swamp build .swamp.yaml pins into $RUNNER_TEMP and put it on PATH.
set -euo pipefail
cd "$(dirname "$0")/.."

# shortcut: the installer can't resolve a bare swampVersion (its pointer file 404s), so pin the full build; drop this once `-V <swampVersion>` works.
build=20261224.173344.0-sha.4c5928ce

version=$(sed -n 's/^swampVersion: *//p' .swamp.yaml)
if [[ $build != "$version"-sha.* ]]; then
  echo "::error::pinned build $build is not swampVersion $version; set it to the build \`swamp --version\` prints"
  exit 1
fi
# An explicit destination keeps the binary off the runner's PATH guesses and skips the installer's /usr/local/bin symlink.
dest=${RUNNER_TEMP:?}/swamp-bin
curl -fsSL https://swamp.club/install.sh | sh -s -- -V "$build" -d "$dest"
echo "$dest" >>"${GITHUB_PATH:?}"
