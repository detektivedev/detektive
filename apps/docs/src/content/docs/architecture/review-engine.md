---
title: Review Engine Architecture
description: RFC for Detektive's 5-stage diff-seeded dual-seat agentic review pipeline, 3-state verifier with recheck, deterministic post-processing, and execution-backed fix verification.
---

This RFC specifies the design of Detektive's core review engine (`@detektive/engine`). Its goal is **high precision without sacrificing recall on ship-stopping defects**: catching both deep cross-file/packaging regressions and concrete everyday bugs while suppressing hallucinations, pre-existing noise, and style nits before a single comment is posted.

## Package Dependency Graph

The engine sits cleanly between the shared schema/harness primitives and the CLI/server consumers so review logic stays testable, deterministic at the edges, and independent of any single LLM vendor or agent SDK.

```mermaid
flowchart TD
  schema["@detektive/schema<br/>Zod v4 contracts, fingerprints, inline suppressions"]
  llm["@detektive/llm<br/>Agentic read-only Harness: detektive | claudecode | opencode | custom"]
  engine["@detektive/engine<br/>5-stage review pipeline & fix verifier"]
  cli["@detektive/cli<br/>detektive review | bench | suppressions"]
  server["@detektive/server<br/>Ingest POST /v1/reviews & suppressions API"]
  web["@detektive/web<br/>Angular dashboard"]

  schema --> llm
  schema --> engine
  llm --> engine
  engine --> cli
  cli -->|POST /v1/reviews & lookup| server
  server --> web
```

- **`@detektive/schema`** remains browser-safe at its root export (with Node-only SHA-256 helpers under `@detektive/schema/node`).
- **`@detektive/llm`** isolates all provider SDKs and agent runtimes behind `Harness.text()` and `Harness.object()`. The built-in `detektive` BYO-key harness natively supports a sandboxed, read-only multi-step tool loop (`read_file`, `list_files`, `grep_search`, `git_show`) over the reviewed checkout.
- **`@detektive/engine`** owns git diff preparation, manifest/guideline discovery, parallel dual-seat candidate finding, second-look coverage auditing, 3-state agentic verification with recheck, deterministic post-processing, and worktree fix verification. Archived experimental strategies from benchmark ablations live under `@detektive/engine/prototypes`.
- **`@detektive/cli`** stays a thin argument-parsing and presentation layer that builds a `Harness`, invokes `@detektive/engine`, and renders human-readable output or `ReviewResult` JSON.

---

## Why Dual-Seat Agentic Discovery + 3-State Verifier?

Benchmarking nine candidate architectures on [ReviewBench](https://github.com/review-bench/ReviewBench) surfaced three clear failure modes in standard AI code reviewers:

| Approach                                                           | How it works                                                                                                                                                                                                                                                                                                 | Primary failure mode                                                                                                                   |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| **Diff-only / context-packed single-pass**                         | Sends raw diffs (or static excerpts) to one model call.                                                                                                                                                                                                                                                      | Misses defects 1–2 hops outside the diff (untouched package manifests, backend handlers, startup wiring); low recall (`~11–20%`).      |
| **Single-finder + aggressive disproof critic**                     | Runs one generalist finder followed by a hostile critic trying to disprove every finding.                                                                                                                                                                                                                    | Strong models already have high precision; an overly skeptical single critic over-rejects subtle bugs and collapses recall (`~6–16%`). |
| **Dual-seat agentic + second-look + 3-state verifier (Detektive)** | Runs two complementary read-only agentic seats in parallel (**High-Impact 2-Hop** ∥ **Thorough 12-Lens**), follows up with a **Second-Look** over unopened/quiet files, verifies facts & consequences with a **3-state agentic verifier** (+ rejected bug/security recheck), and finishes deterministically. | Combines **100% High-severity ship-stopper recall** with broad 12-lens coverage and **>93% grounded precision**.                       |

---

## The 5-Stage Pipeline

```mermaid
flowchart TD
  S1["<b>1. Deterministic Git & Diff Prep</b><br/>3-dot merge-base · detached worktree · noise filter<br/>line-numbered diffs · base-ref guidelines · touched manifests · chunking"]
  Empty{Reviewable hunks?}
  EmptyOut(["Empty ReviewResult (0 LLM calls)"])
  S2A["<b>2a. Seat A: High-Impact 2-Hop Audit</b><br/>Manifests & packaging · 2-hop handler & wiring traces<br/>Runtime compat · severe prod bugs"]
  S2B["<b>2b. Seat B: Thorough 12-Lens Audit</b><br/>System-first inspection across all 12 lenses<br/>Correctness, security, tests, docs, maintainability"]
  S2C["<b>2c. Pass 2: Second-Look Sweep</b><br/>Unopened changed files · quiet files<br/>Sibling-file copies · missed tests & edge cases"]
  HasCand{Candidates > 0?}
  S3["<b>3. 3-State Agentic Verifier + Recheck</b><br/>confirmed | uncertain | rejected (+ duplicateOf)<br/>Independent recheck on rejected bug/security findings"]
  S4["<b>4. Deterministic Post-Processing</b><br/>codeQuote line snapping · lexical Jaccard dedup<br/>SHA-256 fingerprint · suppressions · confidence & budget"]
  S5["<b>5. Execution-Backed Fix Verification</b><br/>Isolated git worktree · git apply · test command<br/>Populates Fix.verified & FixVerification"]
  Out(["Validated ReviewResult (@detektive/schema)"])

  S1 --> Empty
  Empty -- No --> EmptyOut
  Empty -- Yes --> S2A
  Empty -- Yes --> S2B
  S2A --> S2C
  S2B --> S2C
  S2C --> HasCand
  HasCand -- No --> Out
  HasCand -- Yes --> S3
  S3 --> S4
  S4 --> S5
  S5 --> Out
```

### Stage 1: Deterministic Git & Diff Prep

No LLM is called until the repository state and diff inputs are normalized deterministically:

1. **3-dot `merge-base` diffing**: Compute `git merge-base <base> <head>` and diff `<merge-base>..<head>` (equivalent to `base...head`). Changes merged into `main` after the branch diverged are never misattributed to the pull request.
2. **Revision-safe detached worktree**: Materialize a temporary detached worktree at `<head>` when reviewing non-HEAD refs or dirty working trees, so read-only tools always inspect the exact reviewed revision without mutating the checkout.
3. **Deterministic noise filtering**: Strip lockfiles (`pnpm-lock.yaml`, `package-lock.json`, `yarn.lock`, `Cargo.lock`, `go.sum`), binary diffs, minified bundles, sourcemaps, snapshots, and `.detektiveignore` matches before token budgeting.
4. **Line-numbered unified diffs**: Annotate every added and context line with its exact 1-based `head` line number so models never count offsets manually from `@@` headers.
5. **Commit intent metadata**: Extract non-merge commit subjects, bodies, and optional PR title/description so the reviewer understands _why_ a change was made.
6. **Base-revision guidelines discovery**: Load repo-local conventions (`DETEKTIVE.md`, `.detektive/rules.md`, `AGENTS.md`, `CLAUDE.md`, `CONTRIBUTING.md`, `.github/copilot-instructions.md`) from **`baseSha`** via `git show <base>:<path>`, preventing a pull request from rewriting the rules it is judged against.
7. **Touched package & build manifest discovery**: Automatically walk upward from every touched directory to collect nearest manifests (`package.json`, `Cargo.toml`, `pyproject.toml`, `go.mod`, `Dockerfile`, etc.) into `<untrusted_package_manifests>` so packaging `files`, `exports`, `dependencies`, and `engines` are visible upfront without wasting agent turns.
8. **Small / Medium / Large semantic chunking**: Partition diffs by token tier, pairing source files with their matching tests and ranking high-risk subsystems (auth, DB, billing, API routes) first.

---

### Stage 2: Parallel Dual-Seat Agentic Discovery + Second-Look

All discovery runs inside read-only agentic sessions (`read_file`, `list_files`, `grep_search`, `git_show`, strictly confined to the detached `@head` checkout via `realpath` containment). Every untrusted payload (diffs, commits, manifests, guidelines, PR descriptions) is wrapped in explicit `<untrusted_*>` XML delimiters.

#### Pass 1: Parallel Complementary Seats (`Promise.all`)

- **Seat A — High-Impact / Ship-Stopper 2-Hop Audit**: Focuses exclusively on production-breaking defects that sit **1–2 hops outside the diff** in untouched files:
  1. **Packaging, exports & shippability**: Verify every added/renamed file, import, or dependency is included in published package/build manifests (`package.json` `files`/`exports`/`dependencies`, `Cargo.toml`, `pyproject.toml`, `Dockerfile`, registrations).
  2. **2-hop cross-layer & precondition tracing**: Whenever the PR introduces a new call to an existing HTTP endpoint, RPC, service, or store, trace **Hop 1** (the target handler implementation, even if untouched) and **Hop 2** (startup/DI wiring and optional feature flags) to catch failures in valid deployment configs.
  3. **Runtime, version & protocol compatibility**: Cross-check CI/manifest version constraints and exact stdlib API spellings.
  4. **Severe correctness, concurrency & security**: Data loss, auth bypass, crashes, races, and leaks.
- **Seat B — Thorough 12-Lens Audit**: System-first inspection across all 12 lenses (_Fit with design, Completeness, Unexpected additions, Correctness, Production safety, Security & data exposure, Performance, Compatibility, Tests, Documentation, Maintainability, Accessibility_). Explicitly reports concrete low-severity issues and treats the same defect in two separate files/functions as two distinct findings.

Seat A and Seat B run concurrently at single-pass wall-clock latency, and their outputs are lexically pre-deduplicated before Pass 2.

#### Pass 2: Second-Look Coverage Sweep

The engine tracks every file opened via `read_file` / `git_show` (`openedFiles`). Pass 2 launches a fresh agentic session handed:

- All findings already recorded in Pass 1 (instructed **not** to repeat them),
- **`unopenedFiles`**: changed non-generated files that neither Pass 1 seat opened in full,
- **`quietFiles`**: changed files with zero findings so far.

Pass 2 inspects unopened/quiet files, sibling-file copies of Pass 1 defects, missing/weak tests, and stale comments/docs, appending only new findings.

#### Canonical Rule Taxonomy

Every candidate picks a namespaced `RuleId` matching `@detektive/schema`'s contract (`^[a-z0-9][a-z0-9._/-]*$`)—such as `correctness/logic-error`, `security/auth-bypass`, `concurrency/race-condition`, `performance/n-plus-one`, `test/missing-coverage`, `docs/misleading-contract`—so `computeFingerprint({ rule, path, code })` stays stable across models and reruns.

---

### Stage 3: 3-State Agentic Verifier + Independent Recheck

Before post-processing, a read-only **Agentic Verifier** checks every candidate against actual repository code (inspecting callers, guards, types, and tests) and emits a 3-state verdict (`confirmed` | `uncertain` | `rejected`) plus optional `duplicateOf` and calibrated `0..1` confidence:

- **`confirmed`**: The code demonstrates the problem as described and it stems from or sits in code touched by this PR.
- **`rejected`**: Factually false, stated harm does not follow from the code, already handled upstream, untouched pre-existing code, or pure style/formatting taste.
- **`uncertain`**: Cannot be conclusively settled from available code.

#### Anti-Over-Rejection Guardrails & Rejected Recheck

1. **No severity-based rejection**: Real minor/low-severity defects, missing/weak tests, stale docs, and concrete maintainability issues stay `confirmed`.
2. **Distinct locations stay separate**: The same defect in two files/functions is never collapsed as a `duplicateOf`.
3. **Independent Recheck**: Any `bug` or `security` finding marked `rejected` by the verifier is checked again in a **fresh verifier conversation** (not told of the first rejection); it stays rejected only when _both_ verifiers independently reject it.

#### Output Modes (`--mode human | thorough`)

| Setting                      | `human` _(CLI default)_   | `thorough` _(agent / benchmark mode)_                          |
| ---------------------------- | ------------------------- | -------------------------------------------------------------- |
| **Surviving verdicts**       | `confirmed` only (strict) | `confirmed` and `uncertain` (lenient; only `rejected` dropped) |
| **Default comment budget**   | `10`                      | `40`                                                           |
| **Default confidence floor** | `0.7`                     | `0.5`                                                          |

---

### Stage 4: Deterministic Post-Processing

After the LLM stages finish, all remaining transformations are 100% deterministic:

1. **Line-anchor snapping via `codeQuote`**: Locate the verbatim `codeQuote` in the actual `@head` file and snap `[line, endLine]` to exact 1-based lines. Candidates whose `codeQuote` cannot be matched in the file are dropped as hallucinated anchors.
2. **Cross-file preservation**: Because Stage 3 verifies every finding against `@head` with read-only tools, verified findings legitimately anchored on untouched manifests or 1–2 hop target handlers are preserved rather than stripped by hunk-distance clipping.
3. **Lexical Jaccard deduplication**: Merge duplicates on the same file only when they share an exact `fingerprint` **or** overlap within `±3` lines with lexical Jaccard similarity `>= 0.45`—preventing genuinely distinct bugs on adjacent lines from being collapsed.
4. **Stable SHA-256 fingerprinting**: Compute each finding's 32-character lowercase hex fingerprint via `@detektive/schema/node`:
   ```text
   SHA-256(rule + "\0" + path + "\0" + normalizeCode(code)).slice(0, 32)
   ```
5. **Inline & backend suppressions**: Scan the target and preceding lines with `parseInlineDisable()` (`// detektive-disable <rule>: <reason>` and `// detektive-disable-next-line <rule>: <reason>`) and match learned backend suppressions.
6. **Confidence gating & severity-weighted budget**: Drop findings below `confidenceFloor`, then rank surviving unsuppressed findings by severity (`security` > `bug` > `maintainability` > `nit`, tie-broken by confidence) up to `budget`.

---

### Stage 5: Execution-Backed Fix Verification

Detektive's headline guarantee is enforced structurally in `@detektive/schema`: a `Fix` object **cannot** set `verified: true` unless `verification.passed === true` (checked via Zod `.refine()`).

```mermaid
sequenceDiagram
  participant E as Review Engine
  participant WT as Detached Worktree (@head)
  participant T as Test / Build Runner

  E->>WT: git worktree add --detach <tmp> <headSha>
  loop For each budgeted finding with Fix.diff
    E->>WT: git apply --check && git apply
    alt Patch applies cleanly
      E->>T: Run configured verification command (bounded timeout)
      T-->>E: exitCode, durationMs, truncated output (<= 32KB)
      Note over E: Fix.verified = (exitCode === 0)
    else Patch fails to apply
      Note over E: Mark Fix.verified = false with diagnostic error
    end
    E->>WT: git checkout -- . && git clean -fd
  end
  E->>WT: finally: git worktree remove --force <tmp>
```

1. Provision a clean temporary git worktree at `<head>`.
2. Apply `Fix.diff` via `git apply --check && git apply`.
3. Execute the configured test/typecheck/build command with a bounded timeout and record `FixVerification` (`command`, `passed`, `durationMs`, truncated `output`).
4. Set `Fix.verified = true` **only** when `passed === true`, and remove the temporary worktree in a `finally` block.

---

## Empirical Strategy Selection (ReviewBench Ablation)

During design, we evaluated nine strategy variants on two multi-file ReviewBench `corpus/test` pull requests (`brianc/node-postgres#3650` [JS] and `brexhq/CrabTrap#15` [Go], 26 golden TPs total, `google/gemini-4-neon` reviewer & judge):

| Strategy                                                 | Status         | Posted |        Grounded P / R / F1 |       Augmented P / R / F1 | High-Sev F1 |
| -------------------------------------------------------- | -------------- | -----: | -------------------------: | -------------------------: | ----------: |
| `diff-single-pass`                                       | Prototype      |      6 | 100.0% / 11.2% / **20.2%** | 100.0% / 21.0% / **34.6%** |        0.0% |
| `context-packed`                                         | Prototype      |      5 |  100.0% / 7.9% / **14.6%** |  75.0% / 14.9% / **24.8%** |        0.0% |
| `packed-adversarial`                                     | Prototype      |      3 |  100.0% / 6.7% / **12.5%** |   66.7% / 6.7% / **12.1%** |        0.0% |
| `invariant-behavioral-adversarial`                       | Prototype      |      7 | 100.0% / 15.8% / **27.2%** |  83.3% / 22.1% / **34.9%** |        0.0% |
| `packed-fact-check`                                      | Prototype      |      9 | 100.0% / 20.3% / **33.8%** |  75.0% / 25.9% / **38.5%** |        0.0% |
| `multi-specialist-global-rerank`                         | Prototype      |      9 | 100.0% / 20.3% / **33.8%** |  83.3% / 28.1% / **42.0%** |        0.0% |
| **Detektive Dual-Seat + Second-Look + 3-State Verifier** | **Production** | **29** |  **93.8% / 41.8% / 57.8%** |  **97.6% / 61.7% / 75.6%** |  **100.0%** |

All earlier experimental strategies and ReviewBench evaluation harnesses are preserved under `packages/engine/src/prototypes/` (`@detektive/engine/prototypes`) and `prototypes/reviewbench/`.

---

## Phased Rollout Roadmap

| Phase                                                       | Status       | Scope                                                                                                                                                                                                                                                                             | Key Deliverables                                                                                                                              |
| ----------------------------------------------------------- | ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| **Phase 1 — Deterministic Foundation**                      | **Complete** | `@detektive/engine` Stage 1 (git 3-dot diff, detached worktree, noise filter, line-numbered diffs, base-ref guidelines, touched manifests, semantic chunking) + Stage 4 (quote snapping, lexical dedup, SHA-256 fingerprints, inline suppressions, gating, budget).               | Tested git/diff/post-processing foundation wired into `detektive review`.                                                                     |
| **Phase 2 — Dual-Seat Agentic Pipeline & 3-State Verifier** | **Complete** | Sandboxed read-only workspace tools in `@detektive/llm` (`detektive` harness), parallel Dual-Seat discovery (`High-Impact 2-Hop` ∥ `Thorough 12-Lens`), Second-Look coverage sweep, and 3-state agentic verifier with rejected bug/security recheck (`human` & `thorough` modes). | End-to-end `detektive review` + ReviewBench evaluation harness (`57.8%` Grounded F1 / `75.6%` Augmented F1 / `100%` High-Sev F1 on 2-PR POC). |
| **Phase 3 — Execution-Backed Fix Verification**             | Planned      | Stage 5 isolated worktree patching (`git apply`) and sandboxed test/build execution populating `Fix.verified` and `FixVerification`.                                                                                                                                              | Verified vs. unverified badges on every suggested fix in CLI, PR comments, and dashboard.                                                     |
| **Phase 4 — Backend Suppressions & Dispute Loop**           | Planned      | Connect CLI/engine to `@detektive/server` suppression sync (`detektive suppressions list` / `why <fingerprint>`) and PR review ingestion (`POST /v1/reviews`).                                                                                                                    | Full dispute-and-learn loop across teams, backed by Postgres + Angular dashboard.                                                             |
| **Phase 5 — Self-Measured Accuracy (`detektive bench`)**    | Planned      | Implement `detektive bench -n <count>` to replay Detektive on merged PRs, evaluate precision/recall against real reverts/follow-up fixes, and compare harness/model presets.                                                                                                      | Reproducible per-repo accuracy reports for tuning models, confidence floors, and budgets.                                                     |
