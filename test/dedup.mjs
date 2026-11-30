/**
 * L4 selective retention: duplicate collapsing at write and recall time.
 *
 *   node test/dedup.mjs
 *
 * Paper §3.5.3 frames selective retention as deciding what retained state is
 * worth keeping. Duplicate memories are the failure case in miniature: they are
 * not wrong, but once they fill the injection slots they push out the memories
 * that would have said something new.
 *
 * Regression guard: candidate retrieval used AND semantics, so a near-duplicate
 * whose wording differed was never retrieved, the similarity was never computed,
 * and the duplicate was written silently. Live evidence: four active memories
 * carrying the same user preference about custom code, all in one recall block.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStore, similarity, SIMILARITY_THRESHOLD } from '../lib/storage.js'
import { Extractor } from '../lib/extract.js'
import { installCapture } from '../lib/capture.js'
import { RecallService } from '../lib/recall.js'

const dir = mkdtempSync(join(tmpdir(), 'dsi-dedup-'))
const store = new MemoryStore(dir)

// The same user preference, extracted three times with different wording.
const D1 = '用户要求改动不得与既有自定义代码冲突 yang penting ga tabrakan sama custom ku'
const D2 = '用户要求任何改动都不得与其自定义代码冲突 yang penting ga tabrakan sama custom ku'
const D3 = '用户要求改代码时不得与其自定义代码冲突 yang penting ga tabrakan sama custom ku'
assert.ok(similarity(D1, D2) > SIMILARITY_THRESHOLD, 'the fixtures really are near-duplicates')
assert.ok(similarity(D1, D3) > SIMILARITY_THRESHOLD, 'the third wording is a near-duplicate too')

const handlers = new Map()
installCapture(
  { on: (name, fn) => handlers.set(name, fn) },
  {
    appendConversationSlice: (id, records) => store.appendConversationSlice(id, records),
    markPending: (id, seq, scope) => store.markPending(id, seq, scope),
  },
  { enabled: () => true },
)
const feed = (sessionId, cwd, text) =>
  handlers.get('session/flush')({
    id: sessionId,
    header: { cwd },
    snapshotEvents: () => [{ seq: 0, type: 'user/message', time: 1, data: { content: text } }],
  })
const settings = { enabled: true, minImportance: 3, dedup: true, batchMaxChars: 4000, timeoutMs: 5000, fallbackOnBadJson: false, failureMinOccurrences: 3 }
// A fresh Extractor per run: the 30s pump throttle is per instance.
const pumpOnce = (content) =>
  new Extractor(store, settings, async () => JSON.stringify({ memories: [{ kind: 'preference', content, importance: 8 }] }), null).pump()

await feed('s1', '/work/alpha', 'preferensi')
assert.equal((await pumpOnce(D1)).memories, 1, 'the first wording is written')

// Same scope, different wording: this is the duplicate that used to slip through.
await feed('s2', '/work/alpha', 'preferensi')
const second = await pumpOnce(D2)
assert.equal(second.memories, 0, 'a near-duplicate in the same scope is not written again')
assert.equal(second.skipped, 1, 'and it is reported as skipped, not silently dropped')

// A different scope is NOT a duplicate: it records that the same lesson also
// holds in another project, and the scope guard promises such memories are
// demoted at recall, never discarded.
await feed('s3', '/work/beta', 'preferensi')
assert.equal((await pumpOnce(D3)).memories, 1, 'the same lesson in another scope is kept')

const preferences = store.listMemories({ limit: 20 }).filter((m) => m.content.includes('custom ku'))
assert.equal(preferences.length, 2, 'exactly one copy per scope survives')

// Recall still collapses near-duplicates, so the second copy costs no slot.
// Collapsing happens before truncation, so the pool backfills the freed slot.
const distinct = [
  'deploy nginx konfigurasi alpha memakai ansible',
  'rilis nginx konfigurasi beta memakai terraform',
  'nginx konfigurasi port bawaan 8443',
  'nginx konfigurasi butuh reload setelah ubah',
  'nginx konfigurasi upstream di file terpisah',
  'nginx konfigurasi log diputar harian',
]
for (const content of distinct)
  store.insertMemory({ kind: 'fact', content, importance: 7 })

const recall = new RecallService(store, { strategy: 'keyword', maxResults: 5, scoreThreshold: 0, timeoutMs: 2000 })
const hits = await recall.search('nginx konfigurasi custom ku', { maxResults: 5 })

const dupes = preferences.filter((p) => hits.some((h) => h.id === p.id))
assert.ok(dupes.length <= 1, 'at most one copy of the duplicated preference is injected')
assert.equal(hits.length, 5, 'the freed slot is backfilled from the candidate pool')
for (let i = 0; i < hits.length; i++) {
  for (let j = i + 1; j < hits.length; j++) {
    assert.ok(
      similarity(hits[i].content, hits[j].content) <= SIMILARITY_THRESHOLD,
      `injected results ${i} and ${j} are not near-duplicates of each other`,
    )
  }
}

store.close()
rmSync(dir, { recursive: true, force: true })
console.log('dsh-self-improved: duplicate collapsing check passed')
