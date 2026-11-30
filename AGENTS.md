# AGENTS.md

Instructions for AI coding agents working in `dsh-self-improved`.

## Project Overview

`dsh-self-improved` is a local-first DeepSeek Harness (DSH) Cordis plugin providing cross-session long-term memory (L0–L3), deployment-time adaptation (L4), and verifiable inheritance (L5).

## Repository Layout

- `lib/index.js` — Cordis plugin entry point, lifecycle wiring, settings schema, and scheduler registration.
- `lib/*.js` — Core memory, extraction, recall, outcome, failure attribution, compaction, curriculum, ledger, and inheritance modules (see `ARCHITECTURE.md`).
- `client.js` — DSH Web/Desktop UI integration (`Settings → Evolving Memory`, memory browser tab).
- `cordis.patch.yml` — Bundle patch layer declaring the plugin entry.
- `test/` — Unit, revision, theme, and frozen regression (`test/regression/`) test suites.
- `scripts/` — Evaluation scripts (`novelty.mjs`, `regression.mjs`, `backlog.mjs`).

## Coding & Safety Rules

1. **No local machine paths or secrets:** Never commit absolute local user paths (such as `/Users/...` or `/home/...`) or credentials/tokens in source, tests, or documentation. Use relative paths, `import.meta.url`, or environment variables (`DSH_HOME`, `DSH_REPO`).
2. **Runtime compatibility:** Preserve `session.snapshotEvents()` / `session.events` fallbacks in `lib/capture.js` and `scope.load()` guards in `client.js` for DSH `0.1.0`–`0.2.x` compatibility.
3. **Peer dependencies:** `@deepseek-ai/*` packages are peer dependencies provided by the host DSH runtime; never bundle duplicate host packages.
4. **Credential redaction:** Keep `SENSITIVE_RE` redaction active before persisting memories or exporting L5 manifests.
5. **Frozen regression integrity:** `test/regression/tasks.json` is protected by `test/regression/tasks.lock`. Do not modify frozen regression tasks unless intentionally updating the benchmark and regenerating the lock with justification.

## Verification Commands

Run these before committing changes:

```bash
npm run check
npm run revision
npm run regression
```

For quick syntax verification of the client bundle:

```bash
node --check client.js
```
