#!/bin/sh
# PR 6 review read 3 proof: run this branch's read-3 tests on the head that review read (084618a),
# in a throwaway copy of that commit that borrows this checkout's node_modules. The fakes are the
# same on both. Every test is expected to fail there, and to pass here.
#   sh proof/pr6-read3.sh
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
ref=${PROOF_REF:-084618a54a4b68541fdc42c96e6eb40c861520ef}
dir=$(mktemp -d "${TMPDIR:-/tmp}/pr6-read3-proof.XXXXXX")
trap 'rm -rf "$dir"' EXIT
git -C "$here" archive "$ref" | tar -x -C "$dir"
ln -s "$here/node_modules" "$dir/node_modules"
cp "$here/test/bot-pr6-read3.test.ts" "$dir/test/zz-proof-pr6-read3.test.ts"
echo "proof on $ref"
cd "$dir"
# A test that fails can leave its fake connection open, so the run is given a minute and then ended.
node --test --test-timeout=30000 --test-reporter=spec test/zz-proof-pr6-read3.test.ts > "$dir/out.log" 2>&1 &
pid=$!
( sleep 60; kill "$pid" 2>/dev/null ) &
wait "$pid" 2>/dev/null || true
grep -E '^(✔|✖) |^ℹ (tests|pass|fail)' "$dir/out.log" | sed -n '/failing tests:/q;p' || true
