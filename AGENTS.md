# AGENTS.md

`lmcode-js` is the pure ESM JavaScript runtime for lmcode bytecode v6 (loader, strict verifier, synchronous VM, host registry, result sink, canonical standard catalog). It runs on Node.js LTS with no native build and no runtime dependencies. See README.md for usage.

Start with `durable-memory/index.md` for design notes and history.

## Relationships

```repo-map
repo: lmctl-ai/lmcode-js
depends_on: lmctl-ai/lmcode, lmctl-ai/lmcode-cpp
dependents: lmctlhq/lmterm
```

## Build and test

- No install or build step. Entry point: `src/index.mjs`.
- Full check: `npm run check` (pin verification, unit tests, verifier mutations, conformance, sample suite).
- Pieces: `npm test`, `npm run conformance`, `npm run verify:pins`, `npm run sample-suite`.

## Rules for agents

- Files such as `std/`, `conformance/vectors`, `sample-suite/` and the `*.lock` files are synced pins from upstream. Change them with the `scripts/sync-*.mjs` tools, not by hand, and keep `npm run verify:pins` green.
- Keep the runtime dependency-free. VM integers are exact `BigInt`; VM strings are latin-1 byte strings.
- Do not edit `.github/workflows` unless the task is about CI.
- Never commit secrets.
