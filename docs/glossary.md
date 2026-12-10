# Maat Glossary

Short definitions only.

## Pipeline

| Term | Meaning |
|---|---|
| **Fact** | Structured data extracted from code, Git, a classifier, or an enricher. |
| **Collector** | Deterministic reader (AST, Git, files) that emits raw facts. |
| **Classifier** | Probabilistic pre-filter between collectors and LLM enrichers. |
| **Enricher** | LLM step that derives new facts from collected or classified facts. |
| **Rule** | Pure, deterministic function that turns facts into findings. |
| **Finding** | An architectural issue reported by a rule. |
| **Deterministic finding** | Finding built only from collector facts (`requiresVerification` = false). |
| **Probabilistic finding** | Finding that depends on any classifier or enricher fact (`requiresVerification` = true). |
| **Fingerprint** | SHA-256 of `{ ruleId, ruleIdentifier }`. Stable ID of a finding across runs. |
| **Artifact** | Evidence attached to a finding (file, line, symbol, dependency). |
| **Insight** | Derived view over ledger state, shown by `maat report`. |

## Ledger

| Term | Meaning |
|---|---|
| **Ledger** | Append-only `.ndjson` file in the repo storing finding lifecycle history. |
| **LedgerStorage** | Persistence-only plugin (`readAll`, `append`, `appendMany`) wrapped by the core `Ledger`. |
| **Ledger event** | One JSON line with `entryId`, `runId`, and `timestamp`. Detection events carry the full payload; transition events carry only the transition fields. |
| **Fold** | Replay all lines top-to-bottom, merging transition fields onto the prior state of the same `fingerprint`. |
| **Reconciliation** | Comparing current scan findings against the ledger snapshot in `maat check`. |
| **Strict mode** | `check.strict` (default `true`): fails `check` on any active, non-suppressed finding. |

## Finding states

| State | Meaning |
|---|---|
| `finding.observed` | Confirmed active finding. |
| `finding.candidate` | Probabilistic finding waiting for human review. |
| `finding.baselined` | Accepted temporarily until `expiresAt` (1–90 days). Hidden while active. |
| `finding.resolved` | Absent from code, detected by `maat check --ledger`. |
| `finding.revoked` | Dismissed by a human as not an issue (`--reason` required). Hidden from `check`. |

## Lifecycle terms

| Term | Meaning |
|---|---|
| **Baseline** | Temporarily accept `observed` or expired `baselined` findings with an expiry date (`maat baseline`). |
| **Confirm** | Move a `candidate` finding to `observed` (`maat confirm`). |
| **Triage** | Interactive review of `candidate` findings (`maat triage`). |
| **Revoke** | Dismiss a `candidate`, `observed`, or `baselined` finding (`maat revoke --reason`). |
| **Reopen** | Reopen a `revoked` finding (`maat reopen`): `observed` if deterministic, `candidate` if probabilistic. |
| **Report** | Inspect ledger state and insights (`maat report`). |
| **Regression** | A `resolved` finding reappearing with the same fingerprint. |
