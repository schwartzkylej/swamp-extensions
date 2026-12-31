#!/usr/bin/env bash
# The gate must reject testdata/bad, and for the expected reasons.
set -euo pipefail
cd "$(dirname "$0")/.."

if out=$(scripts/gate.sh testdata/bad 2>&1); then
  echo "gate passed testdata/bad; it must fail" >&2
  exit 1
fi
for want in "deno test failed" "grade D" '"unresolved":["testing-completeness"'; do
  if ! grep -qF -- "$want" <<<"$out"; then
    printf 'gate output lacks %s:\n%s\n' "$want" "$out" >&2
    exit 1
  fi
done
echo "gate rejects testdata/bad"
