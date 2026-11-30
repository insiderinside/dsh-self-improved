> **English** | [简体中文](README.zh-CN.md)

# dsh-self-improved

A local-first **long-term memory and self-improvement plugin** for [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness).

> Status: Milestones M0–M20 completed and verified. Local-only research/design notes remain excluded via `.gitignore`.

## What This Is

`dsh-self-improved` adds two missing capabilities to DSH — **cross-session memory** and **self-improvement**:

- **Memory:** After conversations, key takeaways (facts, preferences, events, instructions) are automatically extracted into a local SQLite memory store. Before each new step, relevant memories are automatically recalled and injected for the model.
- **Self-Improvement:** Memories are consolidated, decayed, verified by turn outcomes, and corrected over time; reusable operational procedures (skills) are distilled from verified lessons, and user profiles evolve continuously.

Its architecture is aligned with the four-layer memory pyramid (`L0 Conversation Capture → L1 Memory Extraction → L2 Scenario Summary → L3 User Profile`), while **reusing native DSH services** (`ctx.llm`, `session` events, `agent/pre-step` injection, `dsh-skill`, `storageDomain`). Storage is pure local SQLite (FTS5 + `sqlite-vec`) with zero external data upload.

---

## Feature Status (Roadmap)

| Milestone | Scope | Status |
|---|---|---|
| M0 | Probes: event capture / recall injection / tool registration / settings namespace | ✅ Verified (isolated headless tests) |
| M1 | Memory store: SQLite + FTS5 + `jieba` tokenization + `sqlite-vec`; L0 archival; memory & conversation search tools | ✅ Verified (unit + headless integration) |
| M2 | Extraction pipeline: `ctx.llm` L1 extraction + strict JSON validation/fallback + dedup + re-entrant throttled pump | ✅ Unit tested & verified |
| M3 | Recall injection: `agent/pre-step` auto-injection + keyword/vector/hybrid search (RRF) | ✅ Unit tested & end-to-end verified |
| M4 | Self-improvement: L2/L3 consolidation (versioned scenarios + profile), forgetting decay, correct/forget tools, skill synthesis → `dsh-skill` | ✅ Unit tested & verified |
| M5 | UI / Ops: auto-rendered settings panel + hot-toggle + `/memory` commands + memory browser | ✅ Completed |
| M6 | Growth governance (caps/pruning) + scheduler (nightly review, 15m free maintenance, startup catch-up) | ✅ Completed |
| M7 | **L3 Outcome Verification:** Records `turn/end` reason as evidence; isolates repeated failures; restricts skill synthesis to verified lessons | ✅ Unit + end-to-end verified |
| M7.1 | **Execution Evidence Fix:** Fixed silent drops of `tool/result`, `tool-call`, and `access_count` never incrementing | ✅ 3 bugs fixed |
| M8 | **L4 Failure Attribution:** Attributes recurring `tool + error` patterns to exact steps and distills reusable lessons | ✅ Unit + session log verified |
| M8.1 | **L4 Scope Guard:** Records validity scope (working directory) on lessons; down-weights cross-scope matches without deleting | ✅ Unit + migration + end-to-end verified |
| M9 | **L4 Evidence Provenance:** Links each retained lesson back to its source slice range, auditable via `/memory why` | ✅ Unit + migration + end-to-end verified |
| M10 | **Selective Retention Fix:** Fixed `AND` semantic bug in dedup candidate search that let duplicates pile up in injection slots | ✅ Fixed & verified (4 duplicates → 1) |
| M11 | **Write-Time Semantic Dedup:** Passes existing in-scope memories to the extractor to detect semantic duplicates (non-destructive) | ✅ 9/9 unit tests passing |
| M11.1 | **Unified Scope Check:** Unified empty-scope handling between recall and dedup via a single `scopeCovers()` helper | ✅ Consolidated |
| M12 | **Gray-Zone Arbitration:** Drafts with mid-range similarity (`0.45–0.6`) are arbitrated by LLM to merge rather than drop | ✅ 10/10 unit tests passing |
| M13 | **Dedup Observability:** `/memory status` shows skip/arbitrate/merge counters; `npm run novelty` reports per-batch novelty | ✅ 11/11 unit tests passing |
| M14 | **Frozen Regression Suite:** 13 fixed tasks + SHA-256 frozen hashes (`tasks.lock`) to prevent silent regressions | ✅ `npm run regression` 13/13 |
| R11 Patch | **Credential Filter Regex Fix:** Fixed trailing `\b` miss on `password: <value>` | ✅ Covered by regression task R11 |
| M15 | **Agent System Revision #1:** Cross-scope recall hits are annotated with their source scope | ✅ 13/13 frozen regression + evidence passing |
| M16 | **Backlog Compaction:** `/memory compact` & `memory_compact` merge existing near-duplicates using the M12 arbitration contract | ✅ 13/13 frozen regression + verified |
| M17 | **L4 Revision Ledger:** `/memory revisions` & `memory_revision` log evidence, gate results, usage, and outcomes for kept changes | ✅ 13/13 frozen regression + verified |
| M18 | **L5 Recursive Inheritance:** `/memory manifest`, `/memory inherit`, & `memory_manifest` export/import verifiable manifests with digest checks | ✅ 13/13 frozen regression + verified |
| M18.1 | **Skill Ownership Fix:** Replaced `dsi-` prefix guessing with an in-directory marker file so user-authored skills are never misclassified | ✅ Fixed & verified |
| M19 | **Scheduled Backlog Maintenance:** 15m maintenance tick scans duplicate backlog (merge opt-in); reduced scan latency from 9.4s to 72ms | ✅ `test/compact-schedule.mjs` passing |
| M19.2 | **Skill Namespace Collision Fix:** Resolves colliding skill directory names without appending `-2/-3` suffixes to plugin-managed skills | ✅ `test/revision/skill-collision.mjs` passing |
| M20 | **Self-Curriculum:** `/memory curriculum` & `memory_curriculum` turn repeated failures into runnable exercises that distill into memories + ledger entries | ✅ `test/revision/curriculum.mjs` passing |

---

## Execution Evidence Fixes (M7.1)

L3 outcome verification relies on knowing which lessons actually worked in execution, yet auditing archived sessions revealed that execution evidence had never been persisted:

| Bug | Symptom | Fix |
|---|---|---|
| `tool/result` text dropped | DSH places tool result text inside `block.content[]` (`ToolResultBlock.content`), whereas old code only read top-level `block.text` → 0 tool slices recorded across 66k+ slices | `textOfBlocks()` recursively extracts text |
| Tool actions not recorded | Assistant `tool-call` blocks (tool name + raw args) were never persisted | Added `toolCalls` field saved with assistant slices |
| `access_count` always `0` | No code path ever incremented it, breaking `(1 + log1p(access))` decay weighting | `bumpAccessCount()` incremented by `recall.search()` for returned hits |

Also fixed the `seq = 0` boundary: because the cursor started at `0` and filtered with `seq > cursor`, the first event (`seq = 0`) was silently dropped. `renderPrompt()` was updated to render tool actions and structured errors (`error.name/code`) so execution-only turns are no longer blank when sent to the extractor.

> Security note: Tool results are archived in local JSONL files alongside DSH session logs. Memory extraction still filters credentials via `SENSITIVE_RE` before writing to SQLite, while local archive files should be treated with the same sensitivity as DSH session logs.

---

## L4 Failure Attribution (Deployment-Time Adaptation)

Aligned with deployment-time adaptation principles: L3 decides *what* to learn, while **L4 decides which consequences should persist and shape future steps**.

### Why L3 Alone Is Not Enough

L3 scores at **session granularity**: if a session has 3 successful turns and 2 interrupted turns, every memory produced in that session receives `score = 3/5 = 0.6` — including memories from successful turns. That granularity cannot pinpoint *when a specific tool call should change strategy*.

### Attribution Pipeline

```
tool/call   { turn, step, callId, name }          ← DSH session event
     │
     │ join by callId
     ▼
tool/result { message.source.callId, error{name, code} }
     ▼
FailurePattern { tool, error, code, count, steps[] }
     ▼
describePattern() → injected as instruction candidate in extraction prompt
```

`tool/result` does not carry the tool name directly (`ToolMessageSource` only has `callId`); joining with `tool/call` restores the tool name on 100% of tool slices. Patterns reaching the threshold (`evolve.failure.minOccurrences`, default `3`) are appended to the extraction prompt as factual observations so the extractor can distill `instruction` memories without inventing causal claims or mutating harness code.

---

## L4 Scope Guard (Validity Scope)

A sound lesson applied outside its valid scope causes **experience corruption**. A rule learned in Project A should not be treated as a universal rule in Project B.

### Propagation Chain

```
session.header.cwd
   ▼ persisted by capture.js in queue
extract_state.scope
   ▼ written by extract.js
memories.scope
   ▼ compared against current session cwd in inject.js
recall.search({ scope }) → scopeRank() down-weights cross-scope matches
```

### Scoring Rules

Combined score = **evidence score × scope score**:

| Case | Scope Score | Rationale |
|---|---|---|
| Same `scope` | `1.0` | Same project; lesson applies directly |
| Memory has no `scope` (legacy / universal) | `1.0` | Neutral; legacy memories are not penalized |
| Caller omits `scope` | `1.0` | Backward-compatible fallback |
| Different `scope` | `0.5` | Down-weighted **rather than deleted** |

---

## L4 Evidence Provenance & Audit (`/memory why`)

Every retained memory stores provenance metadata (`source_session_id`, `source_seq_from`, `source_seq_to`, `trials`, `score`, `scope`) so users and agents can audit why a lesson exists:

```
/memory why <id>
```

Example output:

```
Memory #42 [instruction]
Rule: Always read a file before calling edit.
Scope: /path/to/your-project | Evidence: trials=3 score=0.67
Source: session-abc123 [seq 10..18]
```

---

## Selective Retention, Semantic Dedup & Compaction (M10–M13, M16, M19)

1. **Candidate Search Fix (M10):** Fixed FTS5 candidate queries using implicit `AND` (which missed near-duplicates whenever wording differed by a single token), switching to top-keyword `OR` matching plus similarity ranking.
2. **Write-Time Semantic Dedup (M11 & M11.1):** Existing in-scope memories (unified via `scopeCovers()`) are passed to the extractor so semantic duplicates are skipped or updated non-destructively.
3. **Gray-Zone Arbitration (M12):** Drafts with lexical similarity in `0.45–0.60` enter LLM arbitration (`equivalent` / `merge` / `coexist`), merging rare clauses instead of dropping them.
4. **Observability (M13):** `/memory status` displays skip, arbitration, and merge counters; `npm run novelty` measures per-batch knowledge novelty.
5. **Backlog Compaction (M16) & Scheduled Maintenance (M19):** `/memory compact` (and `memory_compact`) clusters and arbitrates existing near-duplicates in SQLite. The 15-minute maintenance tick scans backlog clusters (optimized from `9.4s` down to `72ms` via pre-filtered token indexing) with optional auto-compaction.

---

## Frozen Regression Suite & Agent System Revisions (M14–M15, M17, M20)

- **Frozen Regression Set (M14):** 13 deterministic tasks (`test/regression/`) with SHA-256 integrity verification (`tasks.lock`). Any 1-byte tamper in task definitions fails `npm run regression`. Also caught and fixed **R11** (`SENSITIVE_RE` trailing `\b` missing `password: <value>`).
- **Agent System Revision #1 (M15):** Cross-scope recall hits are explicitly annotated with `(from scope <path>, different from current session)` so down-weighted lessons carry clear provenance context.
- **L4 Revision Ledger (M17):** `/memory revisions` and the `memory_revision` tool record every kept system/workflow revision with `summary`, `motivation`, `evidence`, `gateResult`, `uses`, and `outcomes`.
- **Self-Curriculum (M20):** `/memory curriculum` and `memory_curriculum` turn recurring failure patterns into executable checks; passing exercises distill into verified memories and L4 revision ledger entries.

---

## L5 Recursive Inheritance & Skill Ownership (M18, M18.1, M19.2)

- **Verifiable Inheritance Manifests (M18):** `/memory manifest` and `/memory inherit` (plus `memory_manifest`) export and incrementally import portable JSON manifests containing memories, revision ledgers, generated skills, gates, and lineage digests — rejecting tampered payloads or unredacted credentials.
- **Skill Ownership Marker (M18.1):** Distinguishes plugin-synthesized skills from user-authored `dsi-*` skills using an explicit marker file inside the skill directory rather than guessing by directory prefix.
- **Skill Namespace Collision Fix (M19.2):** Prevents `-2`/`-3` duplicate directory creation by resolving collisions cleanly without overwriting user-authored skills.

---

## L3 Outcome Verification (M7)

- Captures `turn/end` completion reasons (`completed`, `aborted`, `error`, etc.) and updates `trials` / `score` on memories sourced from that turn.
- Automatically isolates memories with repeated negative outcomes.
- Skill synthesis only promotes verified lessons.

---

## Commands & Tools

### Slash Commands

| Command | Description |
|---|---|
| `/memory` | Open or inspect memory status and summary |
| `/memory status` | Show memory counts, dedup skip/arbitration/merge stats, and scheduler state |
| `/memory why <id>` | Trace provenance back to the source conversation slice |
| `/memory compact` | Arbitrate and merge existing near-duplicate memories |
| `/memory revisions` | Inspect the L4 revision ledger |
| `/memory curriculum` | List or run self-curriculum exercises from recurring failures |
| `/memory manifest` | Export a verifiable inheritance manifest |
| `/memory inherit <path>` | Import and verify an inheritance manifest |

### Agent Tools

- `memory_search` — Hybrid keyword + vector recall across stored memories.
- `memory_correct` / `memory_forget` — Update or retire outdated/incorrect memories.
- `memory_compact` — Trigger semantic backlog compaction.
- `memory_revision` — Record or inspect L4 revision ledger entries.
- `memory_curriculum` — Scaffold and run executable self-curriculum exercises.
- `memory_manifest` — Export or verify L5 inheritance manifests.

---

## Installation

### Option 1: Install from GitHub into a DSH Profile

```bash
dsh plugin --profile <your-profile> add github:insiderinside/dsh-self-improved
```

Ensure `"dsh-self-improved"` is listed in `dsh.profile.bundles` in your profile `package.json`, then restart DSH (or let `patchReload: "live"` load it).

> **Peer Dependency Note:** When installing in an existing DSH profile with `pnpm`, avoid hoisting duplicate copies of `@deepseek-ai/*` packages (use `--config.node-linker=hoisted --config.auto-install-peers=false` if your profile uses hoisted dependencies) so Cordis resolves the exact host runtime instances.

### Option 2: Local Development (`link:`)

```bash
git clone https://github.com/insiderinside/dsh-self-improved.git
cd dsh-self-improved
pnpm install
```

Link it in your DSH profile `package.json` as `"dsh-self-improved": "link:/path/to/dsh-self-improved"` and register `"dsh-self-improved"` in `dsh.profile.bundles`.

---

## Configuration

Settings are exposed in the DSH Web/Desktop UI under **Settings → Evolving Memory**:

- **Enable / Disable:** Hot-toggles capture, injection, and all background timers.
- **Recall & Embedding:** Configure FTS5 / `sqlite-vec` hybrid weights and optional local/custom embedding endpoints.
- **Schedule:** Nightly consolidation time (default `22:00`) and 15-minute free maintenance intervals.
- **Evolve & Failure Threshold:** `evolve.failure.minOccurrences` (default `3`).

---

## Testing

```bash
npm run check       # Core capture, outcome, prompt, failure, scope, provenance, dedup, status, schedule & recursion checks
npm run revision    # L4/L5 revision ledger, inheritance, curriculum, skill collision & harness2 claim checks
npm run regression  # 13 frozen regression tasks with SHA-256 lock verification
npm run novelty     # Per-batch knowledge novelty report
```

---

## Runtime Compatibility (DSH 0.1.0 – 0.2.x)

- `lib/capture.js` prefers `session.snapshotEvents()` (DSH `0.1.5+`) and falls back to `session.events` on `0.1.0`.
- `client.js` guards `scope.load()` so settings panels work both on `0.1.0` and on `0.1.5+` auto-refreshing scopes.

---

## Compliance & Acknowledgements

- Independent MIT-licensed implementation reusing DSH native services, with pure local storage.
- Inspired by open-source work from:
  - **[TencentDB Agent Memory](https://github.com/TencentCloud/TencentDB-Agent-Memory)** (MIT) — Four-layer memory pyramid (`L0–L3`) and memory lifecycle design.
  - **[self-improving-agent](https://github.com/pskoett/self-improving-agent)** by **pskoett** — Experience distillation, correction, and skill synthesis patterns.
  - **[harness2](https://github.com/google-research/harness2)** by **Google Research** — Agent system revision concepts, verdict vocabulary, cue/lesson/confidence attribution, and confounded-first evaluation.

## License

[MIT](./LICENSE) © 2026 mashao
