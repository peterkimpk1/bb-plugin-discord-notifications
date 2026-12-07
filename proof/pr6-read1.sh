#!/bin/sh
# PR 6 review read 1 proof: run this branch's read-1 tests on the head that review read
# (0c3d4c8), in a throwaway worktree that borrows this checkout's node_modules. The fakes come from
# cc3c067, the read 1 fix round, which matches 0c3d4c8's source: they model Discord more closely (an
# event goes only to live sessions, each session has its own id and intents, an unmentioned message
# reaches a session without Message Content with no text, a refused intent closes with 4014). The
# fakes at this head also carry PR #5's image intake, which 0c3d4c8 does not have. Every test is
# expected to fail there, and to pass here.
#   sh proof/pr6-read1.sh
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
ref=${PROOF_REF:-0c3d4c87a9fb9cb6e2ee3c49da85a9184a45e2ac}
dir=$(mktemp -d "${TMPDIR:-/tmp}/pr6-read1-proof.XXXXXX")
cleanup() { git -C "$here" worktree remove --force "$dir" >/dev/null 2>&1 || true; rm -rf "$dir"; }
trap cleanup EXIT
git -C "$here" worktree add -q --detach "$dir" "$ref"
ln -s "$here/node_modules" "$dir/node_modules"
fakes=${PROOF_FAKES:-cc3c0671aaa62d0475e36110d5280e0564f1add2}
git -C "$here" show "$fakes:test/fakes/discord.ts" > "$dir/test/fakes/discord.ts"
git -C "$here" show "$fakes:test/fakes/host.ts" > "$dir/test/fakes/host.ts"
cp "$here/test/bot-pr6-read1.test.ts" "$dir/test/zz-proof-pr6-read1.test.ts"
echo "proof on $(git -C "$dir" rev-parse --short HEAD) ($ref)"
cd "$dir"
node --test --test-timeout=30000 --test-reporter=spec test/zz-proof-pr6-read1.test.ts 2>&1 | grep -E '^(✔|✖) |^ℹ (tests|pass|fail)' | sed -n '/failing tests:/q;p' || true
