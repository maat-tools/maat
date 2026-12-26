# Maat

Architectural fitness checks for TypeScript monorepos. Bun workspace; packages live in `packages/`.

## Validation

Run before every commit:

```bash
bun run build
bun run typecheck
bun run lint
bun run test
bun run test:pack
bun run maat check
```

## Packages

| Package | Role |
|---|---|
| `contracts` | Pure types and interfaces; leaf of the dependency graph |
| `vocabulary` | Shared vocabulary constants |
| `utils` | Shared helpers |
| `core` | Ledger and lifecycle validation |
| `kernel` | Pipeline execution |
| `collector-ts` | TypeScript AST collector |
| `collector-git` | Git history collector |
| `enricher-llm` | LLM enricher |
| `coupling-rules` | Coupling rules |
| `connascence-rules` | Connascence rules |
| `git-rules` | Git-based rules |
| `presets-ts` | TypeScript presets |
| `insights` | Insights over ledger state |
| `file-ledger` | File-based `LedgerStorage` |
| `cli` | `maat` command line |
| `testing` | Private test utilities |

## Invariants

- `Rule.evaluate()` is pure and synchronous.
- The pipeline has fixed phases: Collectors, Classifiers (optional), Enrichers (LLM), Rules. An LLM step never feeds another LLM step.
- Any finding that touches a Classifier or Enricher fact is probabilistic: `requiresVerification: true`, state `finding.candidate`.
- All ledger transition validation lives in `@maat-tools/core`. `Ledger` wraps a dumb `LedgerStorage` over an append-only `.ndjson` file.
- Fingerprints are stable SHA-256 hashes of `ruleId + ruleIdentifier`. They never include line numbers, columns, timestamps, or formatted messages.
- Dependency boundaries: `contracts` is pure; `vocabulary` depends on `contracts`; `kernel` depends on `contracts`; `core` depends on `contracts` and `utils`.
- Formatting and linting use Biome. Commits follow Conventional Commits. Code, docs, commits, and PRs are in English.

## Testing

Four layers, ordered from cheapest to most expensive:

1. **State machine (`@maat-tools/core`)**: 100% coverage of ledger transitions and fold invariants.
2. **Unit tests (`packages/*/src/**/*.test.ts`)**: exhaustive, fast, in-process coverage per package, including CLI commands using `ConsoleCapture`, `ExitCapture`, and `LedgerHarness` from `@maat-tools/testing`.
3. **End-to-end (`tests/e2e/`)**: happy path only for each CLI command and pipeline boundary. Flag validation, error paths, and reconciliation branches belong in unit tests.
4. **Packed smoke test (`bun run test:pack`)**: verifies bundled `dist` output and identical fingerprints across Node and Bun.

Do not write ceremonial tests that mirror static literals/constants, assert trivial `instanceof` checks, or pin private internal formulas.

## Terminology

See `docs/glossary.md`.
