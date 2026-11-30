# CLAUDE.md

This file provides guidance to Claude Code when working with code in this repository.

Read `AGENTS.md` and `ARCHITECTURE.md` first for repository rules, module boundaries, and verification commands.

## Quick Commands

```bash
npm run check       # Core unit, outcome, scope, provenance, dedup, and schedule tests
npm run revision    # L4/L5 revision ledger, curriculum, inheritance, and skill-collision tests
npm run regression  # 13 frozen regression tasks with SHA-256 lock verification
npm run novelty     # Per-batch knowledge novelty report
node --check client.js
```

## Key Conventions

- ESM modules (`"type": "module"` in `package.json`).
- Storage is pure local SQLite (`FTS5` + `sqlite-vec`) with `@node-rs/jieba` tokenization.
- Keep `client.js` defensive against DSH runtime differences (`scope.load?.()`).
- Never commit local machine paths, SQLite `.db` files, or credentials.
