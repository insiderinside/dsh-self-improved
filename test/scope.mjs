/**
 * L4 scope-guard checks.
 *
 *   node test/scope.mjs
 *
 * Paper §3.5.4 names "applies a sound lesson outside its valid scope" as a
 * characteristic L4 failure, and §4.1.3 requires recording "provenance, scope
 * of validity, and uncertainty". A lesson learned in one project must not be
 * ranked as if it were universal, but it must not be deleted either — it may
 * still be the right lesson somewhere else.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { MemoryStore } from '../lib/storage.js'
import { RecallService } from '../lib/recall.js'

const dir = mkdtempSync(join(tmpdir(), 'dsi-scope-'))
const store = new MemoryStore(dir)
const settings = { strategy: 'keyword', maxResults: 5, scoreThreshold: 0, timeoutMs: 1000 }

// Distinct lessons from two different projects. Contents stay clearly separate
// (Jaccard well under the duplicate threshold) so this suite isolates scope
// ranking; near-duplicate collapsing has its own suite in dedup.mjs.
const alpha = store.insertMemory({ kind: 'instruction', content: 'deploy nginx konfigurasi alpha memakai ansible playbook', importance: 8, scope: '/work/alpha' })
const beta = store.insertMemory({ kind: 'instruction', content: 'rilis nginx konfigurasi beta memakai terraform module', importance: 8, scope: '/work/beta' })
assert.equal(store.getMemory(alpha.id).scope, '/work/alpha', 'scope is persisted and read back')

const recall = new RecallService(store, settings)
const fromAlpha = await recall.search('deploy nginx konfigurasi', { maxResults: 5, scope: '/work/alpha' })
assert.ok(fromAlpha.some((h) => h.id === alpha.id), 'the in-scope memory is still returned')

// The out-of-scope memory is demoted, not removed: it stays retrievable.
const contents = fromAlpha.map((h) => h.content)
assert.ok(contents.some((c) => c.includes('terraform')), 'a cross-scope memory is demoted but never dropped')

// Ordering: in-scope outranks equally relevant out-of-scope.
const ranked = await recall.search('deploy nginx konfigurasi', { maxResults: 5, scope: '/work/alpha' })
assert.equal(ranked[0].id, alpha.id, 'the in-scope memory ranks first')

// Without a scope nothing is demoted, so legacy callers keep their old order.
const unscoped = await recall.search('deploy nginx konfigurasi', { maxResults: 5 })
assert.equal(unscoped.length, ranked.length, 'omitting scope does not filter anything out')

// Unscoped memories (legacy rows, universal lessons) stay neutral everywhere.
const universal = store.insertMemory({ kind: 'fact', content: 'nginx konfigurasi port bawaan 8443', importance: 8 })
const withUniversal = await recall.search('deploy nginx konfigurasi', { maxResults: 9, scope: '/work/alpha' })
assert.ok(withUniversal.some((h) => h.id === universal.id), 'a scope-less memory is never demoted below retention')

// A memory must not leak its scope into another project's ranking: in each
// project its own lesson outranks the other project's. A scope-less memory is
// neutral and may still lead on relevance alone, so compare the two scoped ones.
const fromBeta = await recall.search('deploy nginx konfigurasi', { maxResults: 5, scope: '/work/beta' })
const betaRank = fromBeta.findIndex((h) => h.id === beta.id)
const alphaRank = fromBeta.findIndex((h) => h.id === alpha.id)
assert.ok(betaRank >= 0 && alphaRank >= 0, 'both scoped memories remain retrievable')
assert.ok(betaRank < alphaRank, "the other project ranks its own lesson above the foreign one")

// Legacy databases: memories + extract_state predate both L3 and L4 columns.
// CREATE TABLE IF NOT EXISTS does not add columns, so the ALTER migration must.
// MemoryStore always opens <dir>/memory.db, so the legacy schema is created there.
store.close()
const legacyDir = mkdtempSync(join(tmpdir(), 'dsi-legacy-'))
const legacy = new DatabaseSync(join(legacyDir, 'memory.db'))
legacy.exec(`
  CREATE TABLE memories (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL, content TEXT NOT NULL,
    importance INTEGER NOT NULL DEFAULT 5, access_count INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'active', supersedes TEXT
  ) STRICT;
  CREATE TABLE extract_state (
    session_id TEXT PRIMARY KEY, processed_seq INTEGER NOT NULL DEFAULT 0,
    pending_seq INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL
  ) STRICT;
  INSERT INTO memories (id, kind, content, importance, access_count, created_at, updated_at, status)
    VALUES ('old1', 'fact', 'memori lama tanpa kolom L3/L4', 6, 0, 1, 1, 'active');
  INSERT INTO extract_state (session_id, processed_seq, pending_seq, updated_at)
    VALUES ('s-old', 0, 10, 1);
`)
legacy.close()

const migrated = new MemoryStore(legacyDir)
const old = migrated.getMemory('old1')
assert.ok(old, 'a legacy row survives the migration')
assert.equal(old.scope, '', 'a legacy row migrates to an empty (unscoped) value')
assert.equal(old.sourceSession, '')
assert.equal(old.trials, 0, 'a legacy row gets the L3 evidence defaults')
const pending = migrated.pendingSessions()
assert.equal(pending.length, 1)
assert.equal(pending[0].scope, '', 'legacy extract_state migrates its scope column')
migrated.markPending('s-old', 12, '/work/alpha')
assert.equal(migrated.pendingSessions()[0].scope, '/work/alpha', 'scope can be recorded after migration')

// A later flush without a scope must not erase a recorded one (a session's cwd is stable).
migrated.markPending('s-old', 14, '')
assert.equal(migrated.pendingSessions()[0].scope, '/work/alpha', 'an empty scope never overwrites a known one')

migrated.close()
rmSync(dir, { recursive: true, force: true })
rmSync(legacyDir, { recursive: true, force: true })
console.log('dsh-self-improved: L4 scope guard check passed')
