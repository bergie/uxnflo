# UxnFlo: Flow-Based Programming for Uxn

This repository is an experimental implementation of classical [Flow-Based Programming](https://en.wikipedia.org/wiki/Flow-based_programming) for the [Uxn virtual machine](https://100r.co/site/uxn.html).

The aim is to make Uxn programs easier to write and debug using the FBP paradigm.

Please see the SPEC.md for details.

## Hello world

A uxnflo program is a `.fbp` graph source: components wired by named ports, with `'quoted'` initial packets feeding data in. This is `apps/hello/hello.fbp`, the repository's hello world:

```
'Hello, ' -> left Concat(uxnflo/concat)
'World!' -> right Concat(uxnflo/concat)
Concat out -> in Say(uxnflo/print)
```

Two initial packets arrive on Concat's ports — `left` latches its string, `right` triggers the concatenation — and the result flows on to `Say`, which writes the payload to the console followed by a newline. Both components come from the built-in library (`manifests/uxnflo.json`, implemented in `lib/fbp/`): arithmetic and string primitives, boolean logic, routing (switch, demux, merge, split, gate, latch) and MessagePack record accessors.

Building and running it is one command each, all POSIX:

```
make graph                      # or: sh scripts/build-graph.sh apps/hello/hello.fbp
uxncli build/hello.rom          # prints: Hello, World!
```

## From .fbp to a running ROM

`scripts/build-graph.sh <graph.fbp> [output.rom]` runs the whole chain with a stock Varvara VM (`uxncli`) and the vendored Drifblim assembler — POSIX sh, awk and sed, no Node.js:

1. **fbpc** (`apps/fbpc/`) compiles the `.fbp` source into a uxnflo graph JSON file (FBP-Protocol graph shape).
2. **manstrip** (`apps/manstrip.tal`) reduces the component manifests to the entries the graph uses and emits its `~include` list from `manifests/uxnflo-deps.json`.
3. **graphc** (`apps/graphc/`) validates the graph (components, ports, ring caps) and compiles the JSON into the kernel's declarative gt tables as a `.tal` file.
4. **link and assemble**: the tables, the kernel (`src/kernel.tal`) and the used component implementations are wrapped into `build/<name>-main.tal` and assembled into a ROM, which executes the graph to quiescence and then halts.

The tools are Uxntal ROMs themselves — fbpc and graphc are uxnflo flows (drive → scan → build → write) — and the script drives them under `uxncli`, patching each tool's per-graph worklist in with awk/sed and re-assembling with Drifblim.

Authoring a new program is therefore: write the `.fbp`, use components from the built-in library (or declare new ones), and run `sh scripts/build-graph.sh my.fbp my.rom`. Every component a graph uses must be declared in `manifests/uxnflo.json` with its port signatures and listed in `manifests/uxnflo-deps.json` with the source files it requires.

## The pieces

- `apps/fbpc/` — the `.fbp` compiler, as a uxnflo flow itself (drive → scan → build → write). Validated against the reference `@noflo/fbp` parser: `apps/fbpc/fx/` holds the accepted fixtures (golden JSON) and the reject fixtures (exact errors), both checked by `make test`.
- `apps/graphc/` — the graph-JSON compiler, also a uxnflo flow. It reads component manifests, validates the graph (components, ports, ring caps) and emits the gt tables the kernel boots from.
- `apps/manstrip.tal` — the per-graph toolchain-artifact generator: a stripped manifest and the include-list fragment for the linking step.
- `apps/hello/` — the hello world (`hello.fbp`) and the recv-park/wake regression graph (`say-first.fbp`, the print node declared before its producer so its first poll blocks).
- `src/kernel.tal` — the Level 0 kernel: processes as suspend-by-exit activations (SPEC §3.9), bounded-ring connections, bracket protocol, scheduler to quiescence.
- `lib/fbp/` — the built-in component library (math, logic, strings, routing, MessagePack record accessors), declared in `manifests/uxnflo.json`.
- `manifests/*.json` — component manifests (noflo-manifest shape): the binding between graph component names, implementation labels and source files.
- `vendor/pi-uxn/` — the reference VM and the test harness (`scripts/run-tests.mjs`).
- `benchmark/` — the `tasks.rom` slice: plain Uxntal vs flow-based, with fixtures, acceptance criteria and results.

## Testing

```
make check   # assemble every ROM with the vendored Drifblim
make test    # kernel/slice TAP suites + fbpc corpus (goldens, rejects)
             # + the Node e2e + the POSIX graph smoke
make lint    # module size and stack-effect linting
```
