#!/bin/sh
# Reset a harness workDir's task tree from the committed fixture corpus.
# Usage: test/fixtures-reset.sh <workdir>
# SPDX-License-Identifier: CC0-1.0
set -e
dst="${1:?usage: fixtures-reset.sh <workdir>}"
root="$(cd "$(dirname "$0")/.." && pwd)"
rm -rf "$dst/tasks"
rm -f "$dst/index.tsv"
mkdir -p "$dst"
cp -R "$root/benchmark/fixtures/tasks" "$dst/tasks"
