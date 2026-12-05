#!/bin/sh
# Reset a workDir for lib-test: hello.txt (24 bytes, LF-terminated) and
# docs/ with one.md and two.md. Usage: test/fixtures-reset-lib.sh <workdir>
set -e
dst="${1:?usage: fixtures-reset-lib.sh <workdir>}"
rm -rf "$dst"
mkdir -p "$dst/docs"
printf 'hello file device tests\n' > "$dst/hello.txt"
printf 'one\n' > "$dst/docs/one.md"
printf 'two\n' > "$dst/docs/two.md"
