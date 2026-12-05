#!/bin/sh
# Reset a harness workDir for the benchmark slice-1 shakeout: the fixture
# corpus plus the two malformed files in the scope directory, and the
# golden index files (the harness File device only reads inside the
# workDir, so the ROM reads them from golden/ there).
# Usage: benchmark/uxnflo/fixtures-reset.sh <workdir>
set -e
dst="${1:?usage: fixtures-reset.sh <workdir>}"
root="$(cd "$(dirname "$0")/../.." && pwd)"
rm -rf "$dst/tasks" "$dst/golden"
mkdir -p "$dst"
cp -R "$root/benchmark/fixtures/tasks" "$dst/tasks"
cp "$root"/benchmark/fixtures/malformed/*.md "$dst/tasks/personal/"
cp -R "$root/benchmark/fixtures/golden" "$dst/golden"
