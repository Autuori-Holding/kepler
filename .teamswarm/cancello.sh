#!/usr/bin/env bash
# TeamSwarm gate for desktop sources: web type check plus the test beside each touched file.
set -euo pipefail
repo=$1
shift
cd desktop
if [ ! -e node_modules ]; then
  ln -s "$repo/desktop/node_modules" node_modules
  trap 'rm -f node_modules' EXIT
fi
tests=()
# The last argument is the dependency folder: naming it in the command is what mounts it in the sandbox.
for file in "$@"; do
  case "$file" in *node_modules) continue ;; esac
  file=${file#desktop/}
  case "$file" in *.test.ts) spec=$file ;; *) spec=${file%.ts}.test.ts ;; esac
  if [ -f "$spec" ]; then tests+=("$spec"); fi
done
./node_modules/.bin/tsc --noEmit -p tsconfig.web.json
if [ ${#tests[@]} -gt 0 ]; then
  ./node_modules/.bin/vitest run "${tests[@]}" --maxWorkers=1 --pool=threads
fi
