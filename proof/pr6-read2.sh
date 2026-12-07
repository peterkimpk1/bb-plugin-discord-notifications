#!/bin/sh
# PR 6 review read 2 proof: run this branch's read-2 tests on the head that review read (fcaa9f0),
# in a throwaway copy of that commit that borrows this checkout's node_modules. The fakes are this
# head's: they differ from fcaa9f0's only by a helper that returns what a channel save answered.
# Every test is expected to fail there, and to pass here.
#   sh proof/pr6-read2.sh
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
ref=${PROOF_REF:-fcaa9f0c73b5284c6fe7a2274540aca6721f3397}
dir=$(mktemp -d "${TMPDIR:-/tmp}/pr6-read2-proof.XXXXXX")
trap 'rm -rf "$dir"' EXIT
git -C "$here" archive "$ref" | tar -x -C "$dir"
ln -s "$here/node_modules" "$dir/node_modules"
cp "$here/test/fakes/discord.ts" "$here/test/fakes/host.ts" "$dir/test/fakes/"
cp "$here/test/bot-pr6-read2.test.ts" "$dir/test/zz-proof-pr6-read2.test.ts"
echo "proof on $ref"
cd "$dir"
node --test --test-timeout=60000 --test-reporter=spec test/zz-proof-pr6-read2.test.ts 2>&1 | grep -E '^(✔|✖) |^ℹ (tests|pass|fail)' | sed -n '/failing tests:/q;p' || true
