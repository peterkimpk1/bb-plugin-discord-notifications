#!/bin/sh
# NM-3472 proof for review read 3 of the cut: run this checkout's tests of that read's six findings
# on 4105979, the commit it reviewed, with this checkout's test fakes, in a throwaway copy of that
# commit that borrows this checkout's node_modules. Expected there: all six tests of
# test/bot-starts-cut3.test.ts fail, and so does the read 3 test of test/host-command.test.ts (a
# command whose shell exited and left a job behind). That file's read 4 test (an exit seen after
# the deadline) fails there too. The other tests of that file pass there: they are read 2's, which
# 4105979 fixed, and two controls.
#   sh proof/cut-read3.sh
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
ref=${PROOF_REF:-4105979}
dir=$(mktemp -d "${TMPDIR:-/tmp}/nm3472-cut-read3-proof.XXXXXX")
trap 'rm -rf "$dir"' EXIT
git -C "$here" archive "$ref" | tar -x -C "$dir"
ln -s "$here/node_modules" "$dir/node_modules"
cp "$here"/test/fakes/*.ts "$dir/test/fakes/"
cp "$here/test/bot-starts-cut3.test.ts" "$here/test/host-command.test.ts" "$dir/test/"
echo "proof on $(git -C "$here" rev-parse --short "$ref") ($ref)"
cd "$dir"
node --test --test-timeout=120000 --test-force-exit --test-reporter=tap test/bot-starts-cut3.test.ts test/host-command.test.ts 2>&1 \
  | grep -E -A${PROOF_CONTEXT:-3} '^(not )?ok [0-9]+ - |^# (pass|fail)|^  error: ' | grep -vE '^--$|^  ---|duration_ms|^  type:|^  location|failureType' | sed -n "1,${PROOF_LINES:-200}p" || true
