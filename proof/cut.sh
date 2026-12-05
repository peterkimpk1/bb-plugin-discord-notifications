#!/bin/sh
# NM-3472 proof for the cut to the minimal live start (NM-3565, decision A): run this checkout's
# tests of the review findings the cut still has to hold on 5de503e, the commit read 3 reviewed,
# with this checkout's test fakes, in a throwaway copy of that commit that borrows this checkout's
# node_modules. Every test named "(read 3, finding N)" is expected to fail there.
#   sh proof/cut.sh
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
ref=${PROOF_REF:-5de503e}
dir=$(mktemp -d "${TMPDIR:-/tmp}/nm3472-cut-proof.XXXXXX")
trap 'rm -rf "$dir"' EXIT
git -C "$here" archive "$ref" | tar -x -C "$dir"
ln -s "$here/node_modules" "$dir/node_modules"
cp "$here"/test/fakes/*.ts "$dir/test/fakes/"
cp "$here/test/bot-starts-reads.test.ts" "$here/test/e2e-script.test.ts" "$dir/test/"
echo "proof on $(git -C "$here" rev-parse --short "$ref") ($ref)"
cd "$dir"
node --test --test-timeout=60000 --test-force-exit --test-reporter=tap test/bot-starts-reads.test.ts test/e2e-script.test.ts 2>&1 \
  | grep -E -A3 '^(not )?ok [0-9]+ - |^# (pass|fail)|^  error: ' | grep -vE '^--$|^  ---|duration_ms|^  type:|^  location|failureType' | sed -n '1,200p' || true
