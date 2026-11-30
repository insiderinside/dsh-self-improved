/**
 * Regression task R12 - opening a legacy database migrates it additively and
 * destroys nothing.
 *
 *   node test/regression/migration.mjs
 *
 * The named failure this prevents: `MemoryStore` runs `ensureColumns()` on open,
 * so pointing new code at a user's existing store must only ADD columns. If a
 * migration ever rewrote or dropped content, the damage would land on real
 * memories - and a 2026-09-19 smoke test already opened the production database
 * by accident (storageRoot defaulted to ~/.dsh/memory), so this path is exercised
 * for real, not hypothetically.
 *
 * The fixture is a pre-L3/L4 database (no source_session / scope / evidence_* /
 * score / trials, and extract_state without scope), built directly so the old
 * layout is faithful rather than "current schema minus columns we remembered".
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { MemoryStore } from '../../lib/storage.js'

const dir = mkdtempSync(join(tmpdir(), 'dsi-migrate-'))
const dbPath = join(dir, 'memory.db')

const LEGACY_ROWS = [
  { id: 'legacy-1', kind: 'preference', content: '用户要求所有回复使用印尼语 Bahasa Indonesia', importance: 9 },
  { id: 'legacy-2', kind: 'fact', content: 'Dokploy 部署会用数据库中的 env 覆盖项目 dotenv 文件', importance: 7 },
  { id: 'legacy-3', kind: 'instruction', content: '数据表格中主数据来源的列筛选必须改为下拉 select', importance: 8 },
  { id: 'legacy-4', kind: 'event', content: 'nginx 生产环境部署必须使用 ansible playbook', importance: 6 },
]

// Build the pre-migration layout exactly as the older plugin created it.
{
  // `supersedes` belongs to the original schema (it carries no L3/L4 comment the way
  // source_session / scope / evidence_* do), so it is NOT part of ensureColumns'
  // migration set - the fixture must already have it.
  const db = new DatabaseSync(dbPath)
  db.exec(`
    CREATE TABLE memories (
      id           TEXT PRIMARY KEY,
      kind         TEXT NOT NULL,
      content      TEXT NOT NULL,
      importance   INTEGER NOT NULL DEFAULT 5,
      access_count INTEGER NOT NULL DEFAULT 0,
      created_at   INTEGER NOT NULL,
      updated_at   INTEGER NOT NULL,
      status       TEXT NOT NULL DEFAULT 'active',
      supersedes   TEXT
    ) STRICT;
    CREATE VIRTUAL TABLE memories_fts USING fts5(
      search_text, kind UNINDEXED, content_rowid UNINDEXED, tokenize = 'unicode61'
    );
    CREATE TABLE extract_state (
      session_id    TEXT PRIMARY KEY,
      processed_seq INTEGER NOT NULL DEFAULT 0,
      pending_seq   INTEGER NOT NULL DEFAULT 0,
      updated_at    INTEGER NOT NULL
    ) STRICT;
  `)
  const ins = db.prepare('INSERT INTO memories (id,kind,content,importance,created_at,updated_at,status) VALUES (?,?,?,?,?,?,?)')
  const fts = db.prepare('INSERT INTO memories_fts (search_text,kind,content_rowid) VALUES (?,?,?)')
  LEGACY_ROWS.forEach((r, i) => {
    ins.run(r.id, r.kind, r.content, r.importance, 1000 + i, 1000 + i, 'active')
    // unicode61 does not segment Chinese; the old writer stored pre-tokenised text.
    // For ASCII-only assertions a plain lowercased copy is enough.
    fts.run(r.content.toLowerCase(), r.kind, r.id)
  })
  db.prepare('INSERT INTO extract_state (session_id,processed_seq,pending_seq,updated_at) VALUES (?,?,?,?)')
    .run('old-session', 0, 3, 1000)
  db.close()
}

// Opening with current code must migrate in place.
const store = new MemoryStore(dir)
const cols = new Set(store.db.prepare('PRAGMA table_info(memories)').all().map((c) => c.name))
for (const c of ['supersedes', 'source_session', 'scope', 'evidence_from', 'evidence_to', 'score', 'trials'])
  assert.ok(cols.has(c), `migration must add memories.${c}`)
const stateCols = new Set(store.db.prepare('PRAGMA table_info(extract_state)').all().map((c) => c.name))
assert.ok(stateCols.has('scope'), 'migration must add extract_state.scope')

// Every legacy row must survive verbatim.
const all = store.listMemories({ limit: 100 })
assert.equal(all.length, LEGACY_ROWS.length, 'no legacy row may be lost')
for (const r of LEGACY_ROWS) {
  const got = store.getMemory(r.id)
  assert.ok(got, `${r.id} must remain readable`)
  assert.equal(got.content, r.content, `${r.id} content must not be rewritten`)
  assert.equal(got.kind, r.kind)
  assert.equal(got.importance, r.importance)
  // Legacy rows carry no provenance; they must read as unscoped/no-evidence rather
  // than as some fabricated default that would look like real evidence.
  assert.equal(got.scope, '', 'legacy rows must stay unscoped')
  assert.equal(got.evidenceFrom, 0)
  assert.equal(got.evidenceTo, 0)
}

// The old extract_state row must keep its watermark (0 means "processed through 0"
// for existing rows; only new inserts use -1) so nothing is re-extracted.
const state = store.db.prepare('SELECT * FROM extract_state WHERE session_id=?').get('old-session')
assert.equal(state.processed_seq, 0, 'existing watermark must not be rewritten')
assert.equal(state.pending_seq, 3)
assert.equal(state.scope, '', 'legacy extract_state rows get an empty scope, not a guessed one')

// Re-opening must be idempotent: migrations are not allowed to double-apply.
store.close()
const again = new MemoryStore(dir)
assert.equal(again.listMemories({ limit: 100 }).length, LEGACY_ROWS.length, 'second open must change nothing')
assert.equal(again.getMemory('legacy-1').content, LEGACY_ROWS[0].content)
again.close()

rmSync(dir, { recursive: true, force: true })
console.log('dsh-self-improved: regression R12 migration safety check passed')
