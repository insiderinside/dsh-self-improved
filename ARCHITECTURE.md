# Architecture

`dsh-self-improved` implements a local-first five-layer memory and adaptation pipeline on top of DeepSeek Harness (DSH) native services (`ctx.llm`, `session` events, `agent/pre-step`, `dsh-skill`, `storageDomain`).

## High-Level Pipeline

```
L0 Capture        session events ──▶ lib/capture.js ──▶ local JSONL archive + seq cursor
                                           │
L1 Extraction     ctx.llm + JSON schema ◀──┘ lib/extract.js + SENSITIVE_RE + semantic dedup
                                           │
L2 Consolidation  scenarios & decay ───────▶ lib/consolidate.js / lib/evolve.js
                                           │
L3 Profile &      turn/end outcomes ───────▶ lib/outcome.js + SQLite (FTS5 + sqlite-vec)
   Outcome                                 │
                                           ▼
Recall & Inject   agent/pre-step ──────────▶ lib/recall.js (RRF) + lib/inject.js (scopeRank)
                                           │
L4 Adaptation     tool/call + tool/result ─▶ lib/failure.js + lib/compact.js + lib/curriculum.js
                                           │
L5 Inheritance    portable manifests ──────▶ lib/inherit.js (digest + credential gate)
```

## Module Map (`lib/`)

| Module | Responsibility |
|---|---|
| `index.js` | Cordis plugin entry, dependency injection, settings binding, and background scheduler |
| `storage.js` | SQLite schema, migrations, FTS5 full-text index, `sqlite-vec` vector tables, and ledger tables |
| `capture.js` | Incremental event capture (`snapshotEvents()` / `events` fallback), `tool-call` / `tool-result` pairing, per-session seq cursor |
| `extract.js` | Prompt rendering, `ctx.llm` structured extraction, JSON validation, `SENSITIVE_RE` redaction, write-time semantic dedup |
| `recall.js` | Hybrid retrieval combining `jieba` + FTS5 + `sqlite-vec` via Reciprocal Rank Fusion (RRF), `scopeCovers()`, `scopeRank()`, `bumpAccessCount()` |
| `inject.js` | `agent/pre-step` memory injection with cross-scope provenance annotations |
| `outcome.js` | L3 `turn/end` outcome tracking (`trials`, `score`), failure isolation, and verified-lesson filtering |
| `consolidate.js` | L2 scenario clustering and L3 versioned user profile maintenance |
| `evolve.js` | Time/access decay, skill synthesis into `dsh-skill` with ownership markers, and collision-safe naming |
| `failure.js` | L4 failure attribution joining `tool/call` and `tool/result` by `callId` |
| `compact.js` | Backlog clustering, gray-zone LLM arbitration (`0.45–0.60`), and scheduled scan/compaction |
| `curriculum.js` | L4 self-curriculum exercises generated from recurring failures |
| `harness2.js` | Verdict vocabulary, cue/lesson/confidence attribution, and revision helpers |
| `inherit.js` | L5 verifiable manifest export/import with SHA-256 digests and credential checks |
| `library.js` | Shared lesson/skill library helpers and injection integration |
| `commands.js` | `/memory` slash commands (`status`, `why`, `compact`, `revisions`, `curriculum`, `manifest`, `inherit`) |
| `tools.js` | Agent tools (`memory_search`, `memory_correct`, `memory_forget`, `memory_compact`, `memory_revision`, `memory_curriculum`, `memory_manifest`) |

## Client Integration (`client.js`)

- Registers the **Evolving Memory** settings section and memory browser UI in DSH Web/Desktop.
- Guards `scope.load?.()` for compatibility across DSH `0.1.0` and `0.1.5+` auto-refreshing settings scopes.

## Verification & Regression Boundary

- `npm run check` verifies core capture, outcome, failure attribution, scope guard, provenance, dedup, arbitration, status, and scheduled compaction.
- `npm run revision` verifies L4 revision ledger, L5 inheritance, curriculum, skill collision handling, and `harness2` claims.
- `npm run regression` enforces 13 frozen tasks locked by `test/regression/tasks.lock`.
