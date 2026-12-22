# uxnflo — Flow-Based Programming for Uxn (SPEC.md, 90K draft)
#
# Build and test with POSIX make + tools + a stock Varvara VM, nothing
# else (utility.md §6.3). The assembler is the vendored include-resume
# Drifblim fork (edit repository), bootstrapped by the vendored stock
# seed ROM and re-assembled to a verified fixpoint. ~include paths are
# project-root-relative and every assembly runs from the repository root.
#
# The TAP suites run through the vendored pi-uxn harness (Node), which
# follows the uxn2 CLI protocol (Varvara 79K: stack pointers snapshot at
# BRK). One divergence remains: the harness's System/wst|rst DEI returns
# the live in-vector depth where stock 79K freezes it at the vector-entry
# value — the k1 park/resume dispatch never reads those ports (SPEC 3.9),
# and the harness correction is flagged for pi-uxn upstream. The forked
# assembler is still the syntax gate: `make check` assembles every ROM
# with it.

UXNCLI ?= $(shell command -v uxncli 2>/dev/null || echo $(HOME)/.local/bin/uxncli)

DRIF := toolchain/drifblim.rom

# every ROM the repo ships: TAP suites, probes and baseline ROMs
# (svc-probe.tal is excluded — its graph tables use the `=` rune on RAM
# labels, which both assemblers reject; a known-broken verification probe)
ROMS := $(filter-out test/svc-probe.tal, \
	$(wildcard test/*-test.tal) $(wildcard test/*-probe.tal) \
	$(wildcard test/cswitch-*.tal) test/console-probe-rom.tal \
	apps/slice1/slice1-test.tal apps/graphc/main.tal apps/fbpc/main.tal \
	apps/manstrip.tal apps/flatten.tal)

all: check

$(DRIF): scripts/drifblim/drifblim.tal scripts/drifblim/core.tal vendor/drifblim.rom
	@mkdir -p toolchain
	@$(UXNCLI) vendor/drifblim.rom scripts/drifblim/drifblim.tal toolchain/drifblim.rom.boot
	@$(UXNCLI) toolchain/drifblim.rom.boot scripts/drifblim/drifblim.tal toolchain/drifblim.rom.self
	@$(UXNCLI) toolchain/drifblim.rom.self scripts/drifblim/drifblim.tal toolchain/drifblim.rom
	@cmp -s toolchain/drifblim.rom.self toolchain/drifblim.rom || { echo "drifblim fixpoint unstable"; exit 1; }

probe-include: $(DRIF)
	@mkdir -p build
	@out=`cd vendor/drifblim-tests && $(UXNCLI) $(CURDIR)/$(DRIF) m.tal m.probe.rom 2>&1`; \
	case "$$out" in *"Reference invalid"*|*"Symbol duplicate"*|*"Path invalid"*) echo "probe-include: $$out"; exit 1;; esac; \
	for l in taa tbb tcc tdd; do \
		grep -aq "$$l" vendor/drifblim-tests/m.probe.rom.sym || { echo "probe-include: $$l unresolved"; exit 1; }; \
	done; \
	echo "probe-include: taa/tbb/tcc/tdd resolved — include resume verified"; \
	rm -f vendor/drifblim-tests/m.probe.rom vendor/drifblim-tests/m.probe.rom.sym

# Assemble every ROM with the vendored toolchain (include-tree gate).
check: $(DRIF) probe-include
	@mkdir -p build; rc=0; \
	for t in $(ROMS); do \
		n=$$(basename $$t .tal); \
		if ! $(UXNCLI) $(DRIF) $$t build/$$n.rom 2> build/$$n.asm.log; then \
			echo "FAIL $$n (assembly)"; cat build/$$n.asm.log; rc=1; \
		elif grep -qE 'Reference invalid|Symbol duplicate|Path invalid' build/$$n.asm.log; then \
			echo "FAIL $$n (unresolved references)"; grep -E 'Reference invalid|Symbol duplicate|Path invalid' build/$$n.asm.log; rc=1; \
		else \
			printf 'ASSEMBLED %s (%s bytes)\n' "$$n" "$$(wc -c < build/$$n.rom | tr -d ' ')"; \
		fi; \
	done; exit $$rc

# TAP suites through the vendored pi-uxn harness (uxn2 CLI protocol), with
# per-suite fixture resets. Needs Node; no npm — the harness is vendored.
# The graph smoke compiles apps/hello/hello.fbp into a ROM with the POSIX
# build chain and checks its Console output.
test:
	node scripts/run-tests.mjs
	node scripts/fbpc-check-goldens.mjs
	node scripts/fbpc-check-rejects.mjs
	node scripts/fbpc-e2e.mjs
	node scripts/contacts-e2e.mjs
	sh scripts/build-graph.sh apps/hello/hello.fbp
	@out=`$(UXNCLI) build/hello.rom`; \
	case "$$out" in *"Hello, World!"*) echo "graph smoke: OK";; *) echo "graph smoke: FAIL: $$out"; exit 1;; esac
	sh scripts/build-graph.sh apps/hello/say-first.fbp
	@out=`$(UXNCLI) build/say-first.rom`; \
	case "$$out" in *"Hello, World!"*) echo "graph wake smoke: OK";; *) echo "graph wake smoke: FAIL: $$out"; exit 1;; esac
	node scripts/flatten-smoke.mjs
	node scripts/flatten-nest-smoke.mjs
	sh scripts/build-graph.sh apps/hello/arith-demo.fbp
	@out=`$(UXNCLI) build/arith-demo.rom`; \
	[ "$$out" = "#" ] && echo "graph flatten smoke: OK" || { echo "graph flatten smoke: FAIL: [$$out]"; exit 1; }
	node scripts/console-svc-test.mjs
	node scripts/screen-svc-test.mjs
	node scripts/console-demo-smoke.mjs
	node scripts/controller-svc-test.mjs

# Compile a .fbp graph into a runnable ROM with the POSIX build chain
# (the toolchain ROMs under uxncli, assembled by the vendored Drifblim;
# no Node). Usage: make graph GRAPH=path/to/graph.fbp [ROM=path/to/out.rom]
GRAPH ?= apps/hello/hello.fbp
ROM ?=
graph: $(DRIF)
	sh scripts/build-graph.sh $(GRAPH) $(ROM)

# Refresh the committed fbpc reference goldens (apps/fbpc/goldens/) from
# the reference @noflo/fbp parser in the sibling noflo checkout — a
# maintainer action after fixture or parser-semantics changes. The CI
# gate only compares fbpc's output against the committed files.
goldens-regen:
	node scripts/fbpc-check-goldens.mjs --regen

# Module discipline (app.md §8): every .tal module under src/ and lib/
# stays under 200 non-blank lines; entry points and test suites warn only.
lint:
	@rc=0; \
	for f in $(wildcard src/*.tal src/**/*.tal lib/*.tal lib/**/*.tal) $(ROMS); do \
		n=$$(awk 'NF { n++ } END { print n + 0 }' $$f); \
		if [ $$n -gt 200 ]; then \
			case $$f in \
				src/*|lib/*) echo "lint: $$f exceeds 200 non-blank lines ($$n)"; rc=1;; \
				*) echo "lint: $$f exceeds 200 non-blank lines ($$n) — warning";; \
			esac; \
		fi; \
	done; exit $$rc

# Dev-time static analysis (advisory, not on the build path): the pi-uxn
# linters over the ~include tree — source rules plus whole-program stack
# inference over the assembled bytes — one entry per shipped ROM family.
# Needs Node and a pi-uxn install; skips silently when either is absent,
# so the zero-install build path never sees it. Accepted findings live in
# analyze-baseline.txt (see its header for the triage notes).
#
# The ./$path entry form dodges a lint.mjs argument-parser bug: it treats
# every token starting with "app" or "lib" as the mode argument, which
# drops any "apps/..." entry path (flagged for pi-uxn upstream).
PIUXN ?= $(HOME)/.pi/agent/npm/node_modules/@meri-imperiumi/pi-uxn

ANALYZE_ENTRIES := src/kernel.tal:lib \
	apps/fbpc/main.tal:app \
	apps/graphc/main.tal:app \
	apps/contacts/contacts-main.tal:app \
	apps/manstrip.tal:app \
	apps/flatten.tal:app

analyze:
	@if ! command -v node >/dev/null 2>&1 || [ ! -f "$(PIUXN)/scripts/lint.mjs" ]; then \
		echo "analyze: skipped (node or pi-uxn not found; set PIUXN)"; \
	else \
		for e in $(ANALYZE_ENTRIES); do \
			f=$${e%%:*}; m=$${e##*:}; \
			node $(PIUXN)/scripts/lint.mjs ./"$$f" "$$m" --baseline analyze-baseline.txt; \
		done; \
	fi

# Vendoring audit (utility.md §6.6): sha256 over each vendored copy and
# local upstream source against vendor/vendor.json.
vendor:
	@sh scripts/vendor-check.sh

clean:
	rm -rf build toolchain

.PHONY: all probe-include check test graph lint analyze vendor clean
