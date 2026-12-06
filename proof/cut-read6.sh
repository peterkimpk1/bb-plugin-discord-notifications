#!/bin/sh
# NM-3472 proof for review read 6 of the cut: run this checkout's tests of that read's four
# findings (NM-3587, A) on cc031cc, the commit it reviewed, with this checkout's test fakes, in a
# throwaway copy of that commit that borrows this checkout's node_modules. Expected there: all six
# tests of test/bot-starts-cut6.test.ts fail. The first five fail on read 6's own inputs: the `#dry`
# inside a local link (at the first pass and at the start gate), `permission: plan`, `[fix] #chore`,
# and the question for `Please #css fix spacing`. The sixth reads the skill and the README.
#   sh proof/cut-read6.sh
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
ref=${PROOF_REF:-cc031cc}
dir=$(mktemp -d "${TMPDIR:-/tmp}/nm3472-cut-read6-proof.XXXXXX")
trap 'rm -rf "$dir"' EXIT
git -C "$here" archive "$ref" | tar -x -C "$dir"
ln -s "$here/node_modules" "$dir/node_modules"
cp "$here"/test/fakes/*.ts "$dir/test/fakes/"
cp "$here/test/bot-starts-cut6.test.ts" "$dir/test/"
echo "proof on $(git -C "$here" rev-parse --short "$ref") ($ref)"
cd "$dir"
node --test --test-timeout=120000 --test-force-exit --test-reporter=tap test/bot-starts-cut6.test.ts 2>&1 \
  | grep -E -A${PROOF_CONTEXT:-3} '^(not )?ok [0-9]+ - |^# (pass|fail)|^  error: ' | grep -vE '^--$|^  ---|duration_ms|^  type:|^  location|failureType' | sed -n "1,${PROOF_LINES:-200}p" || true
