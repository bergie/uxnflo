UxnFlo: Flow-Based Programming for Uxn
======================================

This repository is an experimental implementation of classical [Flow-Based Programming](https://en.wikipedia.org/wiki/Flow-based_programming) for the [Uxn virtual machine](https://100r.co/site/uxn.html).

The aim is to make Uxn programs easier to write and debug using the FBP paradigm.

Please see the SPEC.md for details.

## Hello world

A uxnflo program is a `.fbp` graph source: components wired by named
ports. This is `apps/fbpc/fx/e2e.fbp`, the repository's hello world:

```
'cfg' -> initial Producer(uxnflo-test/produce)
Producer value -> value Consumer(uxnflo-test/consume)
```

An initial packet (`'cfg'`) wakes the producer, which emits integers
1..3 on its `value` port; the consumer receives them into its state
block. The components are Uxntal coroutines — `comp-produce` and
`comp-consume` in `test/k0-test.tal` — declared in a component
manifest (`manifests/uxnflo-test.json`) with their names, source files
and port signatures.

## From .fbp to a running ROM

One command runs the whole chain on the hello world:

```
node scripts/fbpc-e2e.mjs
```

which performs three steps:

1. **fbpc** (`apps/fbpc/`) compiles the `.fbp` source into a uxnflo
   graph JSON file (FBP-Protocol graph shape).
2. **graphc** (`apps/graphc/`) compiles that JSON into the kernel's
   declarative gt tables as a `.tal` file.
3. **link and run**: the tables, the kernel (`src/kernel.tal`) and the
   component implementations assemble into a ROM, which executes the
   graph to quiescence — the script then checks the consumer's state
   block contains `1, 2, 3`.

Authoring a new program is therefore: write the `.fbp`, make sure its
components are declared in a manifest, and run the same three steps
(`scripts/fbpc-e2e.mjs` is the reference for how the phases are
invoked; `scripts/bench-e2e.mjs` is a second example that links a
benchmarked graph against its acceptance harness).

## The pieces

- `apps/fbpc/` — the `.fbp` compiler, as a uxnflo flow itself
  (drive → scan → build → write). Validated against the reference
  `@noflo/fbp` parser: `apps/fbpc/fx/` holds the accepted fixtures
  (golden JSON) and the reject fixtures (exact errors), both checked
  by `make test`.
- `apps/graphc/` — the graph-JSON compiler, also a uxnflo flow. It
  reads component manifests, validates the graph (components, ports,
  ring caps) and emits the gt tables the kernel boots from.
- `src/kernel.tal` — the Level 0 kernel: processes as coroutines,
  bounded-ring connections, bracket protocol, scheduler to quiescence.
- `manifests/*.json` — component manifests (noflo-manifest shape):
  the binding between graph component names, implementation labels
  and source files.
- `vendor/pi-uxn/` — the reference VM and the test harness
  (`scripts/run-tests.mjs`).
- `benchmark/` — the `tasks.rom` slice: plain Uxntal vs flow-based,
  with fixtures, acceptance criteria and results.

## Testing

```
make check   # assemble every ROM with the vendored Drifblim
make test    # kernel/slice TAP suites + fbpc corpus (13 goldens,
             # 12 rejects) + the e2e + the benchmark smoke
make lint    # module size and stack-effect linting
```
