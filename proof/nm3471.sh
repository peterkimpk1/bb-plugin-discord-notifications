#!/bin/sh
# NM-3471 proof: run this branch's new tests on the build it is stacked on (origin/feat/NM-3472-live-starts),
# in a throwaway worktree that borrows this checkout's node_modules and this branch's fake Discord.
# Every test is expected to fail there, and to pass here.
#   sh proof/nm3471.sh
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
ref=${PROOF_REF:-origin/feat/NM-3472-live-starts}
dir=$(mktemp -d "${TMPDIR:-/tmp}/nm3471-proof.XXXXXX")
cleanup() { git -C "$here" worktree remove --force "$dir" >/dev/null 2>&1 || true; rm -rf "$dir"; }
trap cleanup EXIT
git -C "$here" worktree add -q --detach "$dir" "$ref"
ln -s "$here/node_modules" "$dir/node_modules"
# The fake Discord learns reactions and mentions the bot by default; the old build ignores both.
cp "$here/test/fakes/discord.ts" "$dir/test/fakes/discord.ts"
cp "$here/test/bot-mention-ack.test.ts" "$dir/test/zz-proof-nm3471.test.ts"
cp "$here/test/bot-gate.test.ts" "$dir/test/zz-proof-nm3471-gate.test.ts"
echo "proof on $(git -C "$dir" rev-parse --short HEAD) ($ref)"
cd "$dir"
node --test --test-timeout=20000 --test-reporter=spec test/zz-proof-nm3471.test.ts 2>&1 | grep -E '^(✔|✖) |^ℹ (tests|pass|fail)' | sed -n '/failing tests:/q;p' || true
node --test --test-timeout=20000 --test-reporter=spec --test-name-pattern='answers only when mentioned' test/zz-proof-nm3471-gate.test.ts 2>&1 | grep -E '^(✔|✖) |^ℹ (tests|pass|fail)' | sed -n '/failing tests:/q;p' || true
