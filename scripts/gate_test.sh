#!/usr/bin/env bash
# The gate must reject testdata/bad, and for the expected reasons.
set -euo pipefail
cd "$(dirname "$0")/.."

# expect_fail <label> <want>... -- <gate args>: the gate fails and prints every <want>.
expect_fail() {
  local label=$1 wants=() out
  shift
  while [[ $1 != -- ]]; do
    wants+=("$1")
    shift
  done
  shift
  if out=$(scripts/gate.sh "$@" 2>&1); then
    echo "$label: gate passed; it must fail" >&2
    exit 1
  fi
  for want in "${wants[@]}"; do
    if ! grep -qF -- "$want" <<<"$out"; then
      printf '%s: gate output lacks %s:\n%s\n' "$label" "$want" "$out" >&2
      exit 1
    fi
  done
  echo "gate rejects $label"
}

expect_fail testdata/bad "deno test failed" "grade D" '"unresolved":["testing-completeness"' -- testdata/bad

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# A version the parser can't read must fail, not pass as "unpublished".
cp -R testdata/bad "$tmp/bad"
sed -i.orig -E 's/^version:.*/version: "2026.12.31.1"  # trailing comment/' "$tmp/bad/manifest.yaml"
expect_fail "an unparseable version" "can't read a CalVer version" -- "$tmp/bad"

# A bundle that throws when swamp loads it must fail, though deno check passes.
cp -R testdata/bad "$tmp/unloadable"
printf 'setTimeout(() => {\n  throw new Error("load failure");\n});\n' >>"$tmp/unloadable/extensions/behaviors/probe.ts"
expect_fail "a bundle that fails to load" "bundle probe.js fails to load" "load failure" -- "$tmp/unloadable"

# A published version with no publish tag must fail; stub the registry to say it's published.
real=$(command -v swamp)
mkdir "$tmp/bin"
cat >"$tmp/bin/swamp" <<EOF
#!/usr/bin/env bash
if [[ \$1 == extension && \$2 == version ]]; then
  echo '{"extensionName":"@kschwartz/gate-fixture-bad","currentPublished":"2026.12.31.1"}'
  exit 0
fi
exec "$real" "\$@"
EOF
chmod +x "$tmp/bin/swamp"
PATH=$tmp/bin:$PATH expect_fail "a published version without its tag" "tag bad/v2026.12.31.1 is missing" -- testdata/bad
