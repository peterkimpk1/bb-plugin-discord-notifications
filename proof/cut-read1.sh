#!/bin/sh
# NM-3472 proof for review read 1 of the cut: run this checkout's tests of that read's nine
# findings on fc8c345, the commit it reviewed, with this checkout's test fakes, in a throwaway copy
# of that commit that borrows this checkout's node_modules. Every test is expected to fail there.
#   sh proof/cut-read1.sh
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
ref=${PROOF_REF:-fc8c345}
dir=$(mktemp -d "${TMPDIR:-/tmp}/nm3472-cut-read1-proof.XXXXXX")
trap 'rm -rf "$dir"' EXIT
git -C "$here" archive "$ref" | tar -x -C "$dir"
ln -s "$here/node_modules" "$dir/node_modules"
cp "$here"/test/fakes/*.ts "$dir/test/fakes/"
cp "$here/test/bot-starts-cut.test.ts" "$dir/test/"
echo "proof on $(git -C "$here" rev-parse --short "$ref") ($ref)"
cd "$dir"
node --test --test-timeout=60000 --test-force-exit --test-reporter=tap test/bot-starts-cut.test.ts 2>&1 \
  | grep -E -A${PROOF_CONTEXT:-3} '^(not )?ok [0-9]+ - |^# (pass|fail)|^  error: ' | grep -vE '^--$|^  ---|duration_ms|^  type:|^  location|failureType' | sed -n "1,${PROOF_LINES:-200}p" || true
