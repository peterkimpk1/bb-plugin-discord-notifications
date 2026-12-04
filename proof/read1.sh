#!/bin/sh
# NM-3472 proof for review read 1 of PR #5: run this checkout's read-1 tests on 06f0f7a, the commit
# that read reviewed, with this checkout's test fakes, in a throwaway copy of that commit that
# borrows this checkout's node_modules. Every test is expected to fail there. Finding 12 (the
# end-to-end script) was reopened by read 2 and is proved by `proof/read2.sh`.
#   sh proof/read1.sh
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
ref=${PROOF_REF:-06f0f7a}
dir=$(mktemp -d "${TMPDIR:-/tmp}/nm3472-read1-proof.XXXXXX")
trap 'rm -rf "$dir"' EXIT
git -C "$here" archive "$ref" | tar -x -C "$dir"
ln -s "$here/node_modules" "$dir/node_modules"
cp "$here"/test/fakes/*.ts "$dir/test/fakes/"
cp "$here/test/bot-starts-read1.test.ts" "$dir/test/"
echo "proof on $(git -C "$here" rev-parse --short "$ref") ($ref)"
cd "$dir"
node --test --test-timeout=30000 --test-force-exit --test-reporter=tap test/bot-starts-read1.test.ts 2>&1 \
  | grep -E -A2 '^(not )?ok [0-9]+ - |^# (pass|fail)|^  error: ' | grep -vE '^--$|^  ---|duration_ms|^  type:|^  location|failureType' | sed -n '1,120p' || true
