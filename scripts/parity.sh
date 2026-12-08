#!/bin/sh
# Runs the parity suites against another commit's plugin code, by default main.
#
#   scripts/parity.sh [ref] [test file ...]
#
# The commit's source is exported to a temporary directory. This checkout's fakes and parity
# suites replace the commit's own, and this checkout's node_modules is linked in, so nothing is
# installed. A parity suite asserts what main does under a scripted fake Discord and BB, so it
# must pass on main and on this branch alike.
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
ref=${1:-origin/main}
[ $# -gt 0 ] && shift
[ $# -gt 0 ] || set -- test/bot-live-parity.test.ts test/bot-history-parity.test.ts test/discord-outbox.test.ts
dir=$(mktemp -d "${TMPDIR:-/tmp}/discord-parity.XXXXXX")
trap 'rm -rf "$dir"' EXIT
git -C "$root" archive "$ref" | tar -x -C "$dir"
rm -rf "$dir/test/fakes"
cp -R "$root/test/fakes" "$dir/test/fakes"
for file in "$@"; do cp "$root/$file" "$dir/$file"; done
ln -s "$root/node_modules" "$dir/node_modules"
echo "parity: $(git -C "$root" rev-parse --short "$ref") ($ref)"
cd "$dir" && node --test --test-timeout=120000 "$@"
