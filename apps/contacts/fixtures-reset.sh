#!/bin/sh
# Reset a harness workDir for the contacts POC: the fixture corpus plus
# the two malformed files in the scope directory, and the golden index
# (the harness File device only reads inside the workDir, so the ROM
# reads them from golden/ there).
# Usage: apps/contacts/fixtures-reset.sh <workdir>
set -e
dst="${1:?usage: fixtures-reset.sh <workdir>}"
root="$(cd "$(dirname "$0")/../.." && pwd)"
rm -rf "$dst/contacts" "$dst/golden"
mkdir -p "$dst"
cp -R "$root/apps/contacts/fx/contacts" "$dst/contacts"
cp "$root"/apps/contacts/fx/malformed/*.rec "$dst/contacts/personal/"
cp -R "$root/apps/contacts/fx/golden" "$dst/golden"
