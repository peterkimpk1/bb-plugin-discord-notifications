#!/bin/sh
# NM-3472 proof for review read 7 of the cut: run this checkout's tests of that read's seven
# findings and of the rule that replaced the two-copy reading (NM-3610, A) on dd112c9, the commit it
# reviewed, with this checkout's test fakes, in a throwaway copy of that commit that borrows this
# checkout's node_modules. Expected there: all eight tests of test/bot-starts-cut7.test.ts fail.
# Six fail on read 7's own inputs: `password: task:review_fixture_123`, `«NM 47» #chore`,
# `https://example.test/logs/[redacted]output #chore`, the secret `work:chore`, the typed-text map
# and `Please #css use option one`. Two fail on the rule: a home path in a tagged message starts a
# run there, and dd112c9 has no record of whether the sealer changed a message.
#   sh proof/cut-read7.sh
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
ref=${PROOF_REF:-dd112c9}
dir=$(mktemp -d "${TMPDIR:-/tmp}/nm3472-cut-read7-proof.XXXXXX")
trap 'rm -rf "$dir"' EXIT
git -C "$here" archive "$ref" | tar -x -C "$dir"
ln -s "$here/node_modules" "$dir/node_modules"
cp "$here"/test/fakes/*.ts "$dir/test/fakes/"
cp "$here/test/bot-starts-cut7.test.ts" "$dir/test/"
echo "proof on $(git -C "$here" rev-parse --short "$ref") ($ref)"
cd "$dir"
node --test --test-timeout=120000 --test-force-exit --test-reporter=tap test/bot-starts-cut7.test.ts 2>&1 \
  | grep -E -A${PROOF_CONTEXT:-3} '^(not )?ok [0-9]+ - |^# (pass|fail)|^  error: ' | grep -vE '^--$|^  ---|duration_ms|^  type:|^  location|failureType' | sed -n "1,${PROOF_LINES:-200}p" || true
