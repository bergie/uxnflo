#!/bin/sh
# SPDX-License-Identifier: EUPL-1.2
# build-graph.sh — compile a .fbp graph into a runnable ROM with the
# uxnflo toolchain ROMs under a stock Varvara VM. POSIX sh, POSIX/GNU
# text tools and uxncli only; no Node.
#
# Usage: sh scripts/build-graph.sh <graph.fbp> [output.rom]
#
#   <graph>.fbp --(fbpc)--> build/<name>.json        (uxnflo graph JSON)
#     --(manstrip)--> build/<name>-strip.json + -includes.tal
#         (the per-graph manifest and the ~include list: the used
#          components' requires closure plus the base triple)
#     --(graphc)--> build/<name>.tal                (the kernel's gt tables)
#     --(link + drifblim)--> <output.rom>
#
# The per-graph worklists and manifest paths are compiled into the tool
# ROMs (fbpc and graphc take their worklist as pre-filled IIPs in their
# own gt tables; graphc's manifest paths live in comp-scan.tal's
# @scan-m1/@scan-m2 strings), so each phase patches the tool's tables
# with awk/sed into tmp/ and re-assembles a per-graph tool ROM with the
# vendored Drifblim fork. manstrip takes its paths as console arguments
# and needs no patching.
#
# The link phase writes build/<name>-main.tal — the human-inspectable
# wrapper: the device lines, the include fragment, the gt tables, the
# kernel config block, the metadata and the halt-on-quiescence main.
#
# Runs from anywhere; operates on the repository root.
set -eu

root=`CDPATH= cd -- "$(dirname -- "$0")/.." && pwd`
cd "$root"

usage() { echo "usage: $0 <graph.fbp> [output.rom]" >&2; exit 2; }
[ $# -ge 1 ] && [ $# -le 2 ] || usage
src=$1
[ -f "$src" ] || { echo "no such graph: $src" >&2; exit 2; }

case ${2-} in
  '') out=build/`basename "$src" .fbp`.rom ;;
  *) out=$2 ;;
esac
name=`basename "$out" .rom`
case $name in
  *[!a-z0-9-]*) echo "bad ROM name: $name (lowercase, digits, -)" >&2; exit 2 ;;
esac

# the stock VM: $UXNCLI, then PATH, then the conventional local install
UXNCLI=${UXNCLI:-`command -v uxncli 2>/dev/null || echo "$HOME/.local/bin/uxncli"`}
[ -x "$UXNCLI" ] || { echo "no uxncli found (set \$UXNCLI)" >&2; exit 1; }

# run a ROM with a wall-clock guard: GNU timeout, then perl alarm, then
# bare. stdin comes from /dev/null: the toolchain ROMs never read it,
# and an interactive TTY would make uxncli call tcsetattr for its raw
# console mode — from timeout's background process group that raises
# SIGTTOU and stops the process until the guard kills it (exit 124 with
# the work already done)
guard() {
  if command -v timeout >/dev/null 2>&1; then timeout 60 "$@" </dev/null
  elif command -v perl >/dev/null 2>&1; then perl -e 'alarm 60; exec @ARGV' "$@" </dev/null
  else "$@" </dev/null
  fi
}

# the assembler: built by make (the fixpoint bootstrap), not rebuilt here
[ -f toolchain/drifblim.rom ] || {
  echo "toolchain/drifblim.rom missing — run: make toolchain/drifblim.rom" >&2
  exit 1
}

fail() { echo "build-graph: $1" >&2; exit 1; }

# asm <main.tal> <out.rom> <log> — drifblim, judged by artifact + error
# log. drifblim reports every real failure on stderr ("Reference
# invalid", "Writing zero-page", …) and may still write a ROM on some
# failures, so the log is the truth; the VM exit code is not trusted
# everywhere (a clean-log run that produced the ROM is accepted with a
# warning). The target is removed first so a stale ROM cannot mask a
# timed-out run.
asm() {
  rm -f "$2"
  rc=0
  guard "$UXNCLI" toolchain/drifblim.rom "$1" "$2" 2>"$3" || rc=$?
  if grep -qE 'invalid|duplicate|Exceeded|zero-page|Error' "$3"; then
    grep -v -- '-- Unused' "$3" >&2 || true
    fail "assembling $2 failed (drifblim error above)"
  fi
  [ -f "$2" ] || {
    grep -v -- '-- Unused' "$3" >&2 || true
    fail "assembling $2 failed (no ROM, exit $rc)"
  }
  [ $rc -eq 0 ] || echo "warn: assembler exited $rc but produced $2 with a clean log" >&2
}

# the toolchain ROMs: reuse make check's builds when present
tool() { # tool <main.tal> <build/xyz.rom>
  [ -f "$2" ] && return 0
  mkdir -p build
  asm "$1" "$2" tmp/graph-build-tool.log
}
mkdir -p build tmp/graph-build
tool apps/fbpc/main.tal build/fbpc.rom
tool apps/graphc/main.tal build/graphc.rom
tool apps/manstrip.tal build/manstrip.rom
tool apps/flatten.tal build/flatten.rom

scratch=tmp/graph-build/$name
mkdir -p "$scratch"

# the worklist patcher: one gt-iips row (node 0, port 0, str, pool
# length, offset 0) over the gt-data byte pool. Uxntal strings end at
# whitespace, so the pool is the two comma-terminated path tokens and
# the row's length is len(in) + 1 + len(out) bytes.
worklist() { # worklist <graph.tal> <in-path> <out-path> <out.tal>
  inlen=`printf '%s' "$2" | wc -c | tr -d ' '`
  outlen=`printf '%s' "$3" | wc -c | tr -d ' '`
  poollen=`printf '%02x' $(( inlen + 1 + outlen ))`
  awk -v src="$2" -v dst="$3" -v len="$poollen" '
    /^@gt-iips/ { print "@gt-iips 01"; print "\t00 00 01 03 " len " 0000"; skip=1; next }
    skip==1 && /^@gt-names/ { skip=0 }
    skip==1 { next }
    /^@gt-data/ { printf "@gt-data \"%s, \"%s\n", src, dst; next }
    { print }
  ' "$1" > "$4"
}

# ---- phase 1: fbpc — the .fbp into graph JSON ---------------------------
json=build/$name.json
worklist apps/fbpc/graph.tal "$src" "$json" "$scratch/fbpc-graph.tal"
sed "s|~apps/fbpc/graph.tal|~$scratch/fbpc-graph.tal|" \
  apps/fbpc/main.tal > "$scratch/fbpc-main.tal"
asm "$scratch/fbpc-main.tal" "$scratch/fbpc.rom" "$scratch/fbpc.log"
rm -f "$json"
guard "$UXNCLI" "$scratch/fbpc.rom" >/dev/null 2>&1 || true
[ -f "$json" ] || fail "fbpc produced no $json"
echo "FBPC     $src -> $json"

# ---- phase 2: flatten — expand kind=subgraph components -----------------
# Each subgraph component's .fbp is compiled by fbpc to its own JSON, the
# manifest's path fields are retargeted to those JSONs, and the flattener
# inlines the instances into the parent graph. Without subgraphs the
# parent graph is its own flat graph.
flat=build/$name-flat.json
# the gate: the graph uses a subgraph only if one of its components is
# declared kind=subgraph in the manifest
subnames=`grep -o '"name":"[^"]*","path":"[^"]*","kind":"subgraph"' manifests/uxnflo.json | sed 's/.*"name":"//; s/","path".*//'` || true
need=0
for c in `grep -o '"component": "[^"]*"' "$json" | sed 's/.*"component": "//; s/"$//' | sort -u`; do
  for n in $subnames; do
    [ "$c" = "$n" ] && need=1
  done
done
if [ "$need" = "1" ]; then
  cp manifests/uxnflo.json "$flat.manifest"
  subpaths=`grep -o '"path":"[^"]*","kind":"subgraph"' "$flat.manifest" | sed 's/.*"path":"//; s/","kind":"subgraph"$//'` || true
  for p in $subpaths; do
    subbase=`basename "${p%%#*}" .fbp`
    subjson=build/$name-$subbase.json
    worklist apps/fbpc/graph.tal "${p%%#*}" "$subjson" "$scratch/sub-$subbase-graph.tal"
    sed "s|~apps/fbpc/graph.tal|~$scratch/sub-$subbase-graph.tal|" \
      apps/fbpc/main.tal > "$scratch/sub-$subbase-main.tal"
    asm "$scratch/sub-$subbase-main.tal" "$scratch/sub-$subbase.rom" "$scratch/sub-$subbase.log"
    rm -f "$subjson"
    guard "$UXNCLI" "$scratch/sub-$subbase.rom" >/dev/null 2>&1 || true
    [ -f "$subjson" ] || fail "fbpc produced no $subjson for $p"
    sed -e "s|\"$p\"|\"$subjson\"|" "$flat.manifest" > "$flat.manifest.tmp" && mv "$flat.manifest.tmp" "$flat.manifest"
    echo "SUBGRAPH $p -> $subjson"
  done
  rm -f "$flat"
  guard "$UXNCLI" build/flatten.rom "$json" "$flat.manifest" "$flat" >/dev/null 2>&1 || true
  [ -f "$flat" ] || fail "flatten produced no $flat"
  echo "FLATTEN  $json -> $flat"
else
  cp "$json" "$flat"
  rm -f "$flat.manifest"
fi

# ---- phase 3: manstrip — the per-graph manifest + include list ----------
# Runs on the FLAT graph: the used components are the leaves, so the
# deps closure (the strip's subgraph-internals expansion) sees real
# leaf names.
strip=build/$name-strip.json
inc=build/$name-includes.tal
rm -f "$strip" "$inc"
guard "$UXNCLI" build/manstrip.rom "$flat" manifests/uxnflo.json \
  "$strip" "$inc" >/dev/null 2>&1 || true
[ -f "$strip" ] && [ -f "$inc" ] || fail "manstrip produced no $strip/$inc"
echo "MANSTRIP $flat -> $strip + $inc"

# the device boundaries: the graph's boundary components pull in their
# kernel files (the opt-in includes) and arm the device vectors in the
# ROM main. A boundary graph's main must NOT halt — it re-runs after
# every quiescence and the host keeps streaming input (SPEC 6)
bnd_console=0
bnd_screen=0
grep -q '"uxnflo/readconsole"' "$strip" && bnd_console=1
grep -q '"uxnflo/uisvc"' "$strip" && bnd_screen=1
bnd=0
[ $bnd_console = 1 ] && bnd=1
[ $bnd_screen = 1 ] && bnd=1

# ---- phase 4: graphc — the graph JSON into gt tables --------------------
gt=build/$name.tal
worklist apps/graphc/graph.tal "$flat" "$gt" "$scratch/graphc-graph.tal"
sed "s|\"manifests/uxnflo.json 00|\"$strip 00|; s|\"manifests/uxnflo-test.json 00|\"$strip 00|" \
  apps/graphc/comp-scan.tal > "$scratch/graphc-scan.tal"
sed -e "s|~apps/graphc/graph.tal|~$scratch/graphc-graph.tal|" \
  -e "s|~apps/graphc/comp-scan.tal|~$scratch/graphc-scan.tal|" \
  apps/graphc/main.tal > "$scratch/graphc-main.tal"
asm "$scratch/graphc-main.tal" "$scratch/graphc.rom" "$scratch/graphc.log"
rm -f "$gt"
guard "$UXNCLI" "$scratch/graphc.rom" >/dev/null 2>&1 || true
[ -f "$gt" ] || fail "graphc produced no $gt"
echo "GRAPHC   $json -> $gt"

# ---- phase 4: link — the wrapper, then the ROM ---------------------------
main=build/$name-main.tal
{
  cat <<'EOF'
( SPDX-License-Identifier: EUPL-1.2 )
( generated by scripts/build-graph.sh — do not edit )
( the compiled graph, linked against the uxnflo component library and
  run to quiescence; the ROM main halts after the network stops )

|00 @System &vector $2 &expansion $2 &wst $1 &rst $1 &metadata $2 &r $2 &g $2 &b $2 &debug $1 &state $1
|10 @Console &vector $2 &read $1 &pad $4 &type $1 &write $1 &error $1

EOF
  cat "$inc"
  [ $bnd_console = 1 ] && echo "~src/k-console.tal"
  [ $bnd_screen = 1 ] && echo "~src/k-screen.tal"
  cat <<EOF

~$gt

@k-cfg
	=gt-nodes =gt-edges =gt-iips =gt-names =gt-data =g-classes =$name-main =meta
	=k-pcbs =k-conn =k-arrays =k-arena
	0000 0000 00 ( no snapshot hook, no trace ring, tracing off )

@meta 00
	"$name 00
	01
	56 0050

@$name-main ( -- )
EOF
  [ $bnd_console = 1 ] && echo "	;k-on-console .Console/vector DEO2"
  [ $bnd_screen = 1 ] && echo "	;k-on-screen .Screen/vector DEO2"
  [ $bnd = 0 ] && echo "	#80 .System/state DEO"
  cat <<'EOF'
	JMP2r

~src/k-ram.tal
EOF
} > "$main"
asm "$main" "$out" "$scratch/link.log"
echo "LINK     $main -> $out"
echo "run:     $UXNCLI $out"
