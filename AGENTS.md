This repository contains the Flow-Based Programming implementation for the Uxn VM and the Varvara computer system
- Specifications and documentation (in Markdown)
- Runtime library
- Component libraries
- Flow editing tools (eventually)

We should generally avoid 3rd party dependencies. Any dependencies used here must be vendored into the repository. Network installations should only be needed for updating/adding dependencies.

In this repository coding agents _are_ allowed to make commits. Each commit must be atomic, keep the build green, and the commit message must be a short clear single-liner.

See ../noflo/packages/fbp-protocol for the actual FBP Protocol 2.x
