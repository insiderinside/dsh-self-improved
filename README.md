> **English** | [简体中文](README.zh-CN.md)

# dsh-self-improved

A local-first **long-term memory and self-improvement plugin** for [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness).

`dsh-self-improved` adds cross-session memory and experience-driven self-evolution to DSH without sending any data to external servers. All memories, execution evidence, and revision records are stored locally in SQLite (FTS5 + `sqlite-vec`).

## Overview

- **Long-Term Memory (L0–L3):** Automatically captures conversation turns, extracts structured facts/preferences/instructions/events, summarizes scenarios, and maintains a versioned user profile. Relevant memories are automatically injected before each agent step (`agent/pre-step`).
- **Self-Improvement (L3–L5):**
  - **L3 Outcome Verification:** Records turn outcomes (`turn/end`) as evidence for memories; isolates repeated failures and restricts skill synthesis to verified lessons.
  - **L4 Failure Attribution & Scope Guard:** Attributes recurring `tool + error` patterns to exact steps, scopes lessons to their originating working directory (`scope`), and down-weights cross-scope matches instead of deleting them.
  - **L4 Provenance & Revision Ledger:** Links retained memories back to source slice ranges (`/memory why`) and logs revisions with gate results (`/memory revisions`).
  - **L4 Backlog Compaction & Self-Curriculum:** Merges near-duplicate memories (`/memory compact`), runs scheduled 15-minute maintenance scans, and turns repeated failures into runnable self-curriculum exercises (`/memory curriculum`).
  - **L5 Recursive Inheritance:** Exports and verifies signed inheritance manifests (`/memory manifest`, `/memory inherit`) carrying memories, revision ledgers, and generated skills.
- **Hybrid Retrieval:** Combines `jieba` Chinese/English tokenization, SQLite FTS5 keyword search, and `sqlite-vec` vector search via Reciprocal Rank Fusion (RRF), with automatic credential redaction (`SENSITIVE_RE`).

## Architecture

```
L0 Conversation Capture   ──▶ Local JSONL archive + seq cursor
L1 Memory Extraction      ──▶ ctx.llm + strict JSON validation + semantic dedup
L2 Scenario Summary       ──▶ Clustered topic/scenario summaries
L3 User Profile & Outcome ──▶ Versioned profile + turn/end evidence scoring
L4 Adaptation & Ledger    ──▶ Failure attribution, scope guard, provenance, compaction, curriculum
L5 Inheritance            ──▶ Portable manifest export/import with digest verification
```

All components reuse native DSH services (`ctx.llm`, `session` events, `agent/pre-step`, `dsh-skill`, `storageDomain`).

## Installation

### From GitHub (DSH Profile)

Add the plugin to your DSH profile:

```bash
dsh plugin --profile <your-profile> add github:insiderinside/dsh-self-improved
```

Or add it directly in your profile `package.json`:

```json
{
  "dependencies": {
    "dsh-self-improved": "github:insiderinside/dsh-self-improved"
  }
}
```

Ensure `"dsh-self-improved"` is listed in `dsh.profile.bundles` in your profile `package.json`, then restart DSH or let `patchReload: "live"` load it.

### Local Development

```bash
git clone https://github.com/insiderinside/dsh-self-improved.git
cd dsh-self-improved
pnpm install
```

Link it into your DSH profile `package.json` using `"dsh-self-improved": "link:/path/to/dsh-self-improved"` and register it in `dsh.profile.bundles`.

> **Runtime Compatibility Note:** DSH `0.1.5+` uses `session.snapshotEvents()` instead of `session.events`, and `settings` scopes auto-refresh without `scope.load()`. This package guards both APIs so it runs cleanly across DSH `0.1.0` through `0.2.x`.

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

## Configuration

Settings are exposed in the DSH Web/Desktop UI under **Settings → Evolving Memory**:

- **Enable / Disable:** Hot-toggles capture, injection, and all background timers.
- **Recall & Embedding:** Configure FTS5 / `sqlite-vec` hybrid weights and optional local/custom embedding endpoints.
- **Schedule:** Nightly consolidation time (default `22:00`) and 15-minute free maintenance intervals.
- **Evolve & Failure Threshold:** `evolve.failure.minOccurrences` (default `3`).

## Testing

Run the core unit and regression suites:

```bash
npm run check
npm run revision
npm run regression
npm run novelty
```

Individual test suites:

- `node test/check.mjs` — Capture API compatibility, per-session cursor, and client scope guards.
- `node test/outcome.mjs` — L3 outcome verification, isolation, and recall re-ranking.
- `node test/compact-schedule.mjs` — Scheduled backlog maintenance scan.
- `npm run regression` — 13 frozen regression tasks with hash verification.

## Acknowledgements

Inspired by open-source work from:

- **[TencentDB Agent Memory](https://github.com/TencentCloud/TencentDB-Agent-Memory)** (MIT) — Four-layer memory pyramid (L0–L3) and memory lifecycle design.
- **[self-improving-agent](https://github.com/pskoett/self-improving-agent)** by **pskoett** — Experience distillation, correction, and skill synthesis patterns.
- **[harness2](https://github.com/google-research/harness2)** by **Google Research** — Agent system revision concepts, verdict vocabulary, cue/lesson/confidence attribution, and confounded-first evaluation.

## License

[MIT](./LICENSE) © 2026 mashao
