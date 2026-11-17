# Standard REST Endpoints & Stateless CLI Interfaces (`lmcode_std_v3` 226 Signatures)

## Summary

`lmcode-js` implements the expanded `lmcode_std_v3` 226-signature standard catalog and `lmcode_std_rest_v1` controller parity with `lmcode-cpp`, `lmcode-rust`, and `lmcode-go`:

1. **Standard Catalog (`src/std/index.mjs`)**:
   - `registerStandard(registry)` installs all 226 canonical signatures from `std/lmcode-std.schema.json`, including `rest_config(string, string) -> void`, `rest_route(string, string, string) -> void`, `rest_serve() -> void`, `rest_stop() -> void`, `rest_cli(StrList) -> string`, and the 15 `RestExchange` methods.
   - Calling `registerRest(registry, options)` re-binds those 20 signatures to a dedicated `RestController` instance configured with `options`.
2. **Annotated Standard Interfaces (`src/rest/controller.mjs`, `src/rest/router.mjs`)**:
   - Supports `RestGet`, `RestPost`, `RestPut`, `RestDelete`, `RestPatch`, `RestHead`, `RestOptions`, `RestHandler`, `CliCommand`, and `CliOption`.
   - Route templates accept both `{param}` / `{rest...}` and `:param` / `:rest...` placeholders.
   - `rest_config("prefix", "/api")` and `rest_config("max_body_bytes", "...")` configure auto-route prefixing and body limits before `rest_serve()`.
   - `rest_cli(argv)` dispatches stateless CLI invocations across `CliOption`, `CliCommand`, and REST routes using `Program.callIsolated()` so nested entry invocations preserve outer collection run generations.

## Verification

- `npm run check`: `verify:pins`, 47/47 unit tests (`test/rest.test.mjs`), 5/5 verifier mutation checks, 410/410 core vectors, 271/271 stdlib vectors, 9/9 return vectors, 28/28 invocation goldens, 29/29 metadata goldens, 39/39 REST conformance scenarios (in-memory + stdio child process), and 123/123 sample-suite cases.
