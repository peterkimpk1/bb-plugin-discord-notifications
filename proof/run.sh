#!/bin/sh
# NM-3472 proof: run proof/old-branch.test.ts on the rejected branch origin/feat/NM-3439-live-starts,
# in a throwaway worktree that borrows this checkout's node_modules. Every test is expected to fail.
#   sh proof/run.sh
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
ref=${PROOF_REF:-origin/feat/NM-3439-live-starts}
dir=$(mktemp -d "${TMPDIR:-/tmp}/nm3439-proof.XXXXXX")
cleanup() { git -C "$here" worktree remove --force "$dir" >/dev/null 2>&1 || true; rm -rf "$dir"; }
trap cleanup EXIT
git -C "$here" fetch -q origin feat/NM-3439-live-starts
git -C "$here" worktree add -q --detach "$dir" "$ref"
ln -s "$here/node_modules" "$dir/node_modules"
cp "$here/proof/old-branch.test.ts" "$dir/test/zz-proof-nm3472.test.ts"
echo "proof on $(git -C "$dir" rev-parse --short HEAD) ($ref)"
cd "$dir"
node --test --test-timeout=60000 --test-reporter=spec test/zz-proof-nm3472.test.ts 2>&1 | grep -E '^(✔|✖) finding|^ℹ (tests|pass|fail)|AssertionError|^  [a-z].*(started|reached|posted|alert|reply|cap|route|ready)' | sed -n '1,80p' || true
