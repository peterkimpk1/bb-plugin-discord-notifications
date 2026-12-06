#!/bin/sh
# NM-3472 proof for review read 4 of the cut: run this checkout's tests of that read's four findings
# on 5eadfcc, the commit it reviewed, with this checkout's test fakes, in a throwaway copy of that
# commit that borrows this checkout's node_modules. Expected there:
# - test/bot-starts-cut4.test.ts: every test fails (a label written against its reference; a word
#   every object inherits; the tables, which cannot load on that commit because it has no
#   src/own.ts; the skill's text). Read 4's other finding, a tag read from a link label, is covered
#   by the rule that replaced its first fix: proof/cut-read5.sh.
# - test/host-command.test.ts: the read 4 test fails (an exit seen after the deadline), and the
#   other six pass: they are read 2's and read 3's, which that commit fixed.
#   sh proof/cut-read4.sh
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
ref=${PROOF_REF:-5eadfcc}
dir=$(mktemp -d "${TMPDIR:-/tmp}/nm3472-cut-read4-proof.XXXXXX")
trap 'rm -rf "$dir"' EXIT
git -C "$here" archive "$ref" | tar -x -C "$dir"
ln -s "$here/node_modules" "$dir/node_modules"
cp "$here"/test/fakes/*.ts "$dir/test/fakes/"
cp "$here/test/bot-starts-cut4.test.ts" "$here/test/host-command.test.ts" "$dir/test/"
echo "proof on $(git -C "$here" rev-parse --short "$ref") ($ref)"
cd "$dir"
node --test --test-timeout=120000 --test-force-exit --test-reporter=tap test/bot-starts-cut4.test.ts test/host-command.test.ts 2>&1 \
  | grep -E -A${PROOF_CONTEXT:-3} '^(not )?ok [0-9]+ - |^# (pass|fail)|^  error: ' | grep -vE '^--$|^  ---|duration_ms|^  type:|^  location|failureType' | sed -n "1,${PROOF_LINES:-200}p" || true
