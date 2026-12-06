#!/bin/sh
# NM-3472 proof for review read 5 of the cut: run this checkout's tests of that read's three
# findings, and of the rule that replaced the code they were found in (NM-3578, A), on c0b1f51, the
# commit it reviewed, with this checkout's test fakes, in a throwaway copy of that commit that
# borrows this checkout's node_modules. Expected there: all five tests of
# test/bot-starts-cut5.test.ts fail. The first three fail on read 5's own inputs: the `#dry` between
# two link titles, the title with an escaped quote, and the link written against a tag.
#   sh proof/cut-read5.sh
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
ref=${PROOF_REF:-c0b1f51}
dir=$(mktemp -d "${TMPDIR:-/tmp}/nm3472-cut-read5-proof.XXXXXX")
trap 'rm -rf "$dir"' EXIT
git -C "$here" archive "$ref" | tar -x -C "$dir"
ln -s "$here/node_modules" "$dir/node_modules"
cp "$here"/test/fakes/*.ts "$dir/test/fakes/"
cp "$here/test/bot-starts-cut5.test.ts" "$dir/test/"
echo "proof on $(git -C "$here" rev-parse --short "$ref") ($ref)"
cd "$dir"
node --test --test-timeout=120000 --test-force-exit --test-reporter=tap test/bot-starts-cut5.test.ts 2>&1 \
  | grep -E -A${PROOF_CONTEXT:-3} '^(not )?ok [0-9]+ - |^# (pass|fail)|^  error: ' | grep -vE '^--$|^  ---|duration_ms|^  type:|^  location|failureType' | sed -n "1,${PROOF_LINES:-200}p" || true
