#!/bin/sh
# NM-3472 proof for review read 2 of the cut: run this checkout's tests of that read's seven
# findings on 8231bed, the commit it reviewed, with this checkout's test fakes, in a throwaway copy
# of that commit that borrows this checkout's node_modules. Every test is expected to fail there,
# except the controls in test/host-command.test.ts (a command inside its deadline, and a shell
# killed by a signal). That file also holds read 3's and read 4's tests, which fail there too.
#   sh proof/cut-read2.sh
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
ref=${PROOF_REF:-8231bed}
dir=$(mktemp -d "${TMPDIR:-/tmp}/nm3472-cut-read2-proof.XXXXXX")
trap 'rm -rf "$dir"' EXIT
git -C "$here" archive "$ref" | tar -x -C "$dir"
ln -s "$here/node_modules" "$dir/node_modules"
cp "$here"/test/fakes/*.ts "$dir/test/fakes/"
cp "$here/test/bot-starts-cut2.test.ts" "$here/test/host-command.test.ts" "$dir/test/"
echo "proof on $(git -C "$here" rev-parse --short "$ref") ($ref)"
cd "$dir"
node --test --test-timeout=120000 --test-force-exit --test-reporter=tap test/bot-starts-cut2.test.ts test/host-command.test.ts 2>&1 \
  | grep -E -A${PROOF_CONTEXT:-3} '^(not )?ok [0-9]+ - |^# (pass|fail)|^  error: ' | grep -vE '^--$|^  ---|duration_ms|^  type:|^  location|failureType' | sed -n "1,${PROOF_LINES:-200}p" || true
