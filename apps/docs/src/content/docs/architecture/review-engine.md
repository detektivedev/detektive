---
title: Review Engine Architecture
description: RFC for Detektive's 5-stage diff-seeded agentic review pipeline, adversarial verifier, deterministic post-processing, and execution-backed fix verification.
---

This RFC specifies the design of Detektive's core review engine (`@detektive/engine`). Its primary goal is **high precision over high volume**: catching real correctness and security regressions introduced by a pull request while suppressing hallucinations, pre-existing noise, and style nits before a single comment is posted.

## Package Dependency Graph

The engine sits cleanly between the shared schema/harness primitives and the CLI/server consumers so review logic stays testable, deterministic at the edges, and independent of any single LLM vendor or agent SDK.

```text
  @detektive/schema  (Zod v4 contracts, fingerprints, inline suppressions)
         │
         ▼
   @detektive/llm    (Harness interface: detektive | claudecode | opencode | custom)
         │
         ▼
  @detektive/engine  (5-stage review pipeline & fix verifier)
         │
         ▼
   @detektive/cli    (`detektive review`, `bench`, `suppressions`)
         │
         ├──▶ @detektive/server  (ingest POST /v1/reviews, suppressions API)
         └──▶ @detektive/web     (Angular dashboard)
```

- **`@detektive/schema`** remains browser-safe at its root export (with Node-only SHA-256 helpers under `@detektive/schema/node`).
- **`@detektive/llm`** isolates all provider SDKs and agent runtimes behind `Harness.text()` and `Harness.object()`.
- **`@detektive/engine`** owns git diff preparation, prompt assembly, candidate finding, adversarial verification, deterministic post-processing, and worktree fix verification.
- **`@detektive/cli`** stays a thin argument-parsing and presentation layer that builds a `Harness`, invokes `@detektive/engine`, and renders human-readable output or `ReviewResult` JSON.

---

## Why Diff-Seeded Agentic Review + Adversarial Verifier?

Most AI code reviewers fall into one of two failure modes:

| Approach                                                   | How it works                                                                                                                                                                                                     | Primary failure mode                                                                                                                           |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| **Diff-only single-pass**                                  | Sends raw unified diffs to one model call and posts every returned issue.                                                                                                                                        | Lacks cross-file context (callers, types, invariants, middleware), causing high false-positive rates and missed subtle regressions.            |
| **Commit-by-commit review**                                | Reviews each commit sequentially and aggregates comments.                                                                                                                                                        | Noisy on real PRs where later commits fix earlier WIP commits, wastes tokens re-reading churned hunks, and misses interactions across commits. |
| **Diff-seeded agentic + adversarial verifier (Detektive)** | Seeds review from the 3-dot `merge-base` PR diff, inspects full repository context at `head` (agentically or via deterministic packing), then runs an adversarial critic pass and deterministic post-processing. | Combines PR-scoped focus with repo-wide factual grounding and an explicit disproof stage that eliminates speculative findings.                 |

Separating **candidate generation** (recall-oriented) from **adversarial verification** (precision-oriented) mirrors how strong human reviewers work: first hypothesize what might break, then actively try to prove the hypothesis wrong against the real codebase before speaking up.

---

## The 5-Stage Pipeline

```text
┌───────────────────────────┐
│ 1. Deterministic Git &    │  3-dot merge-base, detached worktree, noise filter,
│    Diff Prep              │  line-numbered diffs, commit intent, chunking
└─────────────┬─────────────┘
              ▼
┌───────────────────────────┐
│ 2. Candidate Finder Pass  │  Canonical rule taxonomy, XML untrusted delimiters,
│                           │  agentic exploration OR deterministic context pack
└─────────────┬─────────────┘
              ▼
┌───────────────────────────┐
│ 3. Adversarial Verifier   │  6-point disproof rubric, batched critic execution,
│    (Critic Pass)          │  calibrated 0..1 confidence scores
└─────────────┬─────────────┘
              ▼
┌───────────────────────────┐
│ 4. Deterministic          │  codeQuote line snapping, hunk-proximity check,
│    Post-Processing        │  dedup, SHA-256 fingerprint, suppressions, budget
└─────────────┬─────────────┘
              ▼
┌───────────────────────────┐
│ 5. Execution-Backed Fix   │  Isolated worktree + `git apply` + test command
│    Verification           │  populates Fix.verified & FixVerification
└───────────────────────────┘
```

### Stage 1: Deterministic Git & Diff Prep

No LLM is called until the repository state and diff inputs are normalized deterministically:

1. **3-dot `merge-base` diffing**: Compute `git merge-base <base> <head>` and diff `<merge-base>..<head>` (equivalent to `base...head`). This ensures changes merged into `main` after the branch diverged are never misattributed to the pull request.
2. **Revision-safe detached worktree**: When reviewing a non-working-tree ref (or whenever the working tree is dirty), materialize a temporary detached worktree at `<head>`. Agentic file reads and line-number lookups always inspect the exact reviewed revision—never stray uncommitted edits—and never mutate the user's checkout.
3. **Deterministic noise filtering**: Strip lockfiles (`pnpm-lock.yaml`, `package-lock.json`, `yarn.lock`, `Cargo.lock`, `go.sum`), binary diffs, minified bundles, sourcemaps, and generated build outputs before token budgeting.
4. **Line-numbered unified diffs**: Annotate every added and context line with its exact 1-based `head` file line number so models never have to count offsets manually from `@@ -a,b +c,d @@` headers.
5. **Commit intent metadata**: Extract commit subjects, bodies, and optional PR title/description so the reviewer understands _why_ a change was made (preventing false positives on intentional breaking changes or migrations).
6. **Repository guidelines discovery**: Load repo-local conventions (`AGENTS.md`, `CLAUDE.md`, `.detektive.*`) as advisory context while keeping system safety rules authoritative.
7. **Small / Medium / Large semantic chunking**:
   - **Small PRs** (fits comfortably within one review window): review the entire diff in a single candidate pass so cross-file interactions stay visible in one prompt.
   - **Medium PRs**: partition by semantic locality (directory / package / import affinity, pairing source files with their tests) and run bounded concurrent finder passes.
   - **Large PRs**: summarize the PR-wide file inventory first, then chunk by package/subsystem boundaries with strict per-chunk token ceilings and explicit cross-file summary headers.

---

### Stage 2: Candidate Finder Pass

The Candidate Finder inspects each chunk and emits structured candidate findings conforming to a Zod schema (via `harness.object()`).

#### Canonical Rule Taxonomy

Every candidate must pick a namespaced `RuleId` matching `@detektive/schema`'s contract (`^[a-z0-9][a-z0-9._/-]*$`) from a canonical taxonomy—for example:

- `correctness/null-deref`, `correctness/unchecked-error`, `correctness/off-by-one`, `correctness/type-mismatch`
- `security/sql-injection`, `security/command-injection`, `security/auth-bypass`, `security/path-traversal`, `security/secret-leak`
- `concurrency/race-condition`, `concurrency/missing-await`, `concurrency/deadlock`
- `performance/unbounded-query`, `performance/n-plus-one`, `performance/memory-leak`
- `maintainability/dead-branch`, `maintainability/resource-leak`

Constraining rule IDs to a canonical taxonomy keeps `computeFingerprint({ rule, path, code })` stable across models and reruns. Without canonical rule names, two runs could label the same bug `sec/sqli` vs `security/sql-injection` and bypass learned suppressions.

#### Untrusted-Data XML Delimiters

Repository diffs, commit messages, file contents, and guidelines are untrusted inputs that may contain adversarial instructions (prompt injection in comments, test fixtures, or PR descriptions). Every untrusted payload is wrapped in explicit XML boundary tags (e.g. `<untrusted_diff>`, `<untrusted_commit_metadata>`, `<untrusted_file_context>`) with system instructions explicitly forbidding execution of instructions found inside those blocks.

#### Adaptive Strategy by Harness Capability

The engine inspects `harness.info.capabilities?.agentic`:

- **Agentic harnesses (`capabilities.agentic === true`, e.g. `claudecode`, `opencode`)**: Receive the diff seed and inspect the detached `head` worktree directly under `permissionMode: 'read-only'` (`Read`, `Glob`, `Grep` allowed; mutating tools and shell execution denied) to verify callers, type definitions, guards, and tests.
- **Non-agentic harnesses (`capabilities.agentic === false`, e.g. `detektive` BYO-key)**: Receive a deterministic context pack assembled in Stage 1—enclosing function/class bodies, local imports, sibling type definitions, and directly referenced test snippets—so single-shot models still have strong grounding without tool use.

Each candidate finding includes a verbatim `codeQuote` from the target file at `head`, an initial `severity` (`bug | security | maintainability | nit`), `category`, `message`, `rationale`, optional proposed unified `fix` diff, and preliminary confidence.

---

### Stage 3: Adversarial Verifier / Critic Pass

Every candidate finding from Stage 2 is challenged by an **Adversarial Verifier** whose explicit job is to **disprove** the finding before it can survive to post-processing.

#### 6-Point Disproof Rubric

Each candidate is evaluated against six concrete failure criteria:

1. **Factuality against actual code**: Does the quoted snippet exist at the claimed file and line in `head`, and does the code actually behave the way the finding claims?
2. **Reachability & real impact**: Is the buggy path actually reachable under realistic inputs, or is it already prevented by upstream validation, TypeScript types, middleware, or callers?
3. **Diff causality**: Was the defect introduced or materially worsened by this PR's diff, rather than being an untouched pre-existing issue?
4. **Intent & convention alignment**: Does the commit metadata or repository guidelines show that this behavior is intentional (e.g. an explicit migration, test fixture, or documented invariant)?
5. **Non-duplication & non-triviality**: Is this a concrete bug/security/maintainability defect rather than a speculative "consider refactoring" nit or a duplicate of another candidate?
6. **Proposed fix soundness**: If a patch is attached, is it syntactically valid, scoped to the defect, and free of obvious regressions?

#### Batched Execution & Confidence Calibration

- Candidates are grouped by file/subsystem into **batched critic calls** so verification scales smoothly in cost and latency even on medium or large PRs.
- For agentic harnesses, the critic can issue targeted read-only lookups to verify counter-evidence (e.g. checking a caller or schema validator).
- The critic outputs a verdict (`keep` / `drop`), a short disproof or confirmation note, and a **calibrated confidence score in `0..1`**:
  - `0.90 – 1.00`: Proven defect with direct code evidence and clear failure mode.
  - `0.70 – 0.89`: High-likelihood bug or security issue with concrete trigger path.
  - `< 0.70`: Speculative, edge-case dependent, or style preference (dropped by default under `--confidence 0.7`).

---

### Stage 4: Deterministic Post-Processing

After the LLM stages finish, all remaining transformations are 100% deterministic and reproducible:

1. **Line-anchor snapping via `codeQuote`**: Locate the candidate's verbatim `codeQuote` in the actual `head` file content and snap `line` and `endLine` to the exact 1-based range. Candidates whose `codeQuote` cannot be matched in the file are rejected as hallucinated anchors.
2. **Hunk-proximity check**: Verify that each snapped `[line, endLine]` overlaps—or sits within a small configurable proximity window of—a modified diff hunk in that file, preventing off-diff drift comments.
3. **Deduplication**: Merge duplicate candidates targeting the same `(path, overlapping line range, rule or category)`, keeping the highest-confidence, best-explained instance.
4. **Stable SHA-256 fingerprinting**: Compute each finding's 32-character lowercase hex fingerprint via `@detektive/schema/node`'s `computeFingerprint({ rule, path, code })`:
   ```text
   SHA-256(rule + "\0" + path + "\0" + normalizeCode(code)).slice(0, 32)
   ```
   Because `normalizeCode()` collapses whitespace and omits line numbers, suppressions survive unrelated edits and reformatting.
5. **Inline & backend suppressions**:
   - Scan the target line and preceding line with `parseInlineDisable()` from `@detektive/schema`:
     - `// detektive-disable <rule>: <reason>`
     - `// detektive-disable-next-line <rule>: <reason>`
   - Match fingerprints against learned backend suppressions (when connected to `@detektive/server`).
   - Matching findings are marked `suppressed: true` with `suppressedReason` populated and counted in `ReviewMetrics.suppressed`.
6. **Confidence gating**: Drop any finding with `confidence < confidenceFloor` (default `0.7`).
7. **Severity-weighted comment budget**: Rank surviving unsuppressed findings by severity tier (`security` and `bug` before `maintainability`, and `nit` last), breaking ties by verified fix status and calibrated confidence, then cap posted findings at `budget` (default `10`).

---

### Stage 5: Execution-Backed Fix Verification

Detektive's headline guarantee is enforced structurally in `@detektive/schema`: a `Fix` object **cannot** set `verified: true` unless `verification.passed === true` (checked via Zod `.refine()`).

For each budgeted finding that includes a proposed `Fix.diff`:

1. **Isolated worktree**: Provision a clean temporary git worktree checked out at `<head>` (with dependencies linked/available as configured) so verification never touches the developer's workspace.
2. **Apply patch**: Run `git apply --check` followed by `git apply` with `Fix.diff`. If the patch does not apply cleanly, record `verified: false` (or strip the malformed fix).
3. **Execute verification command**: Run the configured test/typecheck/build command (e.g. `pnpm test` or a targeted package test command) with a bounded timeout.
4. **Record `FixVerification`**:
   - `command`: exact command executed (up to 1,024 chars)
   - `passed`: `true` iff exit code is `0`
   - `durationMs`: wall-clock runtime in milliseconds
   - `output`: truncated stdout/stderr (up to 32,768 chars) for PR / dashboard display
   - `Fix.verified`: set to `true` **only** when `passed === true`.
5. **Cleanup**: Remove the temporary worktree deterministically in a `finally` block.

Findings whose fixes fail verification are never silently labelled verified—they are either marked `verified: false` with diagnostic output or downgraded during ranking so developers always know whether a suggested patch actually compiles and passes tests.

---

## Phased Rollout Roadmap

| Phase                                                       | Scope                                                                                                                                                                                                                                                                                | Key Deliverables                                                                           |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| **Phase 1 — Deterministic Foundation & Single-Pass Engine** | Stand up `@detektive/engine` with Stage 1 (git 3-dot diff, detached worktree, noise filter, line-numbered diffs) + Stage 2 (canonical rule taxonomy, XML delimiters) + Stage 4 (anchor snapping, fingerprinting, inline suppressions, gating, budget) wired into `detektive review`. | Real end-to-end `ReviewResult` output from `detektive review` with unit and fixture tests. |
| **Phase 2 — Adversarial Verifier & Context Packing**        | Add Stage 3 (batched 6-point disproof critic + confidence calibration) and deterministic context packing for non-agentic harnesses (`detektive`), plus Small/Medium/Large semantic chunking.                                                                                         | Measurable false-positive reduction across both BYO-key and agentic harnesses.             |
| **Phase 3 — Execution-Backed Fix Verification**             | Implement Stage 5 isolated worktree patching (`git apply`) and sandboxed test/build execution populating `Fix.verified` and `FixVerification`.                                                                                                                                       | Verified vs. unverified badges on every suggested fix in CLI, PR comments, and dashboard.  |
| **Phase 4 — Backend Suppressions & Dispute Loop**           | Connect CLI/engine to `@detektive/server` suppression sync (`detektive suppressions list` / `why <fingerprint>`) and PR review ingestion (`POST /v1/reviews`).                                                                                                                       | Full dispute-and-learn loop across teams, backed by Postgres + Angular dashboard.          |
| **Phase 5 — Self-Measured Accuracy (`detektive bench`)**    | Implement `detektive bench -n <count>` to replay Detektive on merged PRs, evaluate precision/recall against real reverts/follow-up fixes, and compare harness/model presets.                                                                                                         | Reproducible per-repo accuracy reports for tuning models, confidence floors, and budgets.  |
