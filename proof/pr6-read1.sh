#!/bin/sh
# PR 6 review read 1 proof: run this branch's read-1 tests on the head that review read
# (0c3d4c8), in a throwaway worktree that borrows this checkout's node_modules and this branch's
# fakes. The fakes model Discord more closely (an event goes only to live sessions, each session has
# its own id and intents, an unmentioned message reaches a session without Message Content with no
# text, a refused intent closes with 4014) and let BB retitle a thread. Every test is expected to fail
# there, and to pass here.
#   sh proof/pr6-read1.sh
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
ref=${PROOF_REF:-0c3d4c87a9fb9cb6e2ee3c49da85a9184a45e2ac}
dir=$(mktemp -d "${TMPDIR:-/tmp}/pr6-read1-proof.XXXXXX")
cleanup() { git -C "$here" worktree remove --force "$dir" >/dev/null 2>&1 || true; rm -rf "$dir"; }
trap cleanup EXIT
git -C "$here" worktree add -q --detach "$dir" "$ref"
ln -s "$here/node_modules" "$dir/node_modules"
cp "$here/test/fakes/discord.ts" "$dir/test/fakes/discord.ts"
cp "$here/test/fakes/host.ts" "$dir/test/fakes/host.ts"
cp "$here/test/bot-pr6-read1.test.ts" "$dir/test/zz-proof-pr6-read1.test.ts"
echo "proof on $(git -C "$dir" rev-parse --short HEAD) ($ref)"
cd "$dir"
node --test --test-timeout=30000 --test-reporter=spec test/zz-proof-pr6-read1.test.ts 2>&1 | grep -E '^(✔|✖) |^ℹ (tests|pass|fail)' | sed -n '/failing tests:/q;p' || true
