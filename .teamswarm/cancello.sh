#!/usr/bin/env bash
# TeamSwarm gate for desktop sources: web type check plus the test beside each touched file.
set -euo pipefail
repo=$1
shift
cd desktop
if [ ! -e node_modules ]; then
  ln -s /home/autcir/Projects/kepler/desktop/node_modules node_modules
  trap 'rm -f node_modules' EXIT
fi
tests=()
for file in "$@"; do
  file=${file#desktop/}
  case "$file" in *.test.ts) spec=$file ;; *) spec=${file%.ts}.test.ts ;; esac
  if [ -f "$spec" ]; then tests+=("$spec"); fi
done
./node_modules/.bin/tsc --noEmit -p tsconfig.web.json
if [ ${#tests[@]} -gt 0 ]; then
  ./node_modules/.bin/vitest run "${tests[@]}" --configLoader runner --maxWorkers=1 --pool=threads
fi
