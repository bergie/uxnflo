#!/bin/sh
# Reset the data-filewrite harness workDir.
# SPDX-License-Identifier: CC0-1.0
set -e
dst="${1:?usage: fixtures-reset-fw.sh <workdir>}"
mkdir -p "$dst"
rm -rf "$dst/tmp"
rm -f "$dst/fw-test.tsv"
