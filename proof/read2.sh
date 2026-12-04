#!/bin/sh
# NM-3472 proof for review read 2 of PR #5: run this checkout's read-2 tests on f9d9d6a, the commit
# that read reviewed, with this checkout's test fakes, in a throwaway copy of that commit that
# borrows this checkout's node_modules. Every test named "(PR 5 read 2, finding N)" is expected to
# fail there, except the one named "declared limit", which states what no fix can close.
#   sh proof/read2.sh
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
ref=${PROOF_REF:-f9d9d6a}
dir=$(mktemp -d "${TMPDIR:-/tmp}/nm3472-read2-proof.XXXXXX")
trap 'rm -rf "$dir"' EXIT
git -C "$here" archive "$ref" | tar -x -C "$dir"
ln -s "$here/node_modules" "$dir/node_modules"
cp "$here"/test/fakes/*.ts "$dir/test/fakes/"
cp "$here/test/bot-starts-read2.test.ts" "$here/test/e2e-script.test.ts" "$here/test/egress-urls.test.ts" "$dir/test/"
echo "proof on $(git -C "$here" rev-parse --short "$ref") ($ref)"
cd "$dir"
node --test --test-timeout=30000 --test-force-exit --test-reporter=tap test/bot-starts-read2.test.ts test/e2e-script.test.ts test/egress-urls.test.ts 2>&1 \
  | grep -E -A2 '^(not )?ok [0-9]+ - |^# (pass|fail)|^  error: ' | grep -vE '^--$|^  ---|duration_ms|^  type:|^  location|failureType' | sed -n '1,160p' || true
