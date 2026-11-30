/**
 * L3 behavior check: turn outcome → memory evidence → skill success filter.
 *
 *   node test/outcome.mjs
 *
 * Verifies the paper's L3 loop end to end (observe → acquire → update → reshape):
 *   learner state (turn/end reason) → evidence on source memories → verified-only
 *   experience acquisition → evidence-ranked recall.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStore } from '../lib/storage.js'
import { installOutcomeCapture, collectOutcome, outcomeOfEvent } from '../lib/outcome.js'
import { evidenceFactor, memoryScore } from '../lib/evolve.js'
import { RecallService } from '../lib/recall.js'

const dir = mkdtempSync(join(tmpdir(), 'dsi-l3-'))
const store = new MemoryStore(dir)

/** Drive one session/flush through a fake ctx. */
async function flush(ctx, session) {
  await ctx.listeners.get('session/flush')(session)
}

// --- 1. turn/end reason → success/failure -----------------------------------
assert.equal(outcomeOfEvent({ type: 'turn/end', data: { reason: { kind: 'completed' } } }), true)
assert.equal(outcomeOfEvent({ type: 'turn/end', data: { reason: { kind: 'error' } } }), false)
assert.equal(outcomeOfEvent({ type: 'turn/end', data: { reason: { kind: 'aborted' } } }), false)
assert.equal(outcomeOfEvent({ type: 'turn/start', data: {} }), undefined)
// Unknown future reason kinds must not be read as success.
assert.equal(outcomeOfEvent({ type: 'turn/end', data: { reason: { kind: 'plugin-specific' } } }), false)

const okSession = {
  id: 'ok-1',
  snapshotEvents: () => [
    { seq: 0, type: 'turn/start', data: { turn: 0 } },
    { seq: 1, type: 'turn/end', data: { turn: 0, reason: { kind: 'completed' } } },
  ],
}
const badSession = {
  id: 'bad-1',
  snapshotEvents: () => [
    { seq: 0, type: 'turn/start', data: { turn: 0 } },
    { seq: 1, type: 'turn/end', data: { turn: 0, reason: { kind: 'error', error: { message: 'boom', code: 'X' } } } },
  ],
}

assert.deepEqual(collectOutcome(okSession), { completed: 1, failed: 0 })
assert.deepEqual(collectOutcome(badSession), { completed: 0, failed: 1 })

// --- 2. evidence lands on the source session's memories ---------------------
const good = store.insertMemory({ kind: 'instruction', content: 'jalankan pnpm test sebelum push', importance: 9, sourceSession: 'ok-1' })
const bad = store.insertMemory({ kind: 'instruction', content: 'hapus node_modules untuk mempercepat build', importance: 9, sourceSession: 'bad-1' })

const listeners = new Map()
const ctx = { listeners, on: (name, fn) => listeners.set(name, fn), get: () => undefined }
installOutcomeCapture(ctx, store, { enabled: () => true })
await flush(ctx, okSession)
await flush(ctx, badSession)

assert.equal(store.getMemory(good.id).score, 1, 'successful session must score its memory 1')
assert.equal(store.getMemory(good.id).trials, 1)
assert.equal(store.getMemory(bad.id).score, 0, 'failed session must score its memory 0')
assert.equal(store.getMemory(bad.id).trials, 1)

// --- 3. repeated flush is idempotent (no double-counting) -------------------
await flush(ctx, okSession)
assert.equal(store.getMemory(good.id).trials, 1, 'a repeated flush must not add evidence twice')

// A new completed turn is genuinely new evidence and does count.
const okSession2 = {
  id: 'ok-1',
  snapshotEvents: () => [
    { seq: 0, type: 'turn/start', data: { turn: 0 } },
    { seq: 1, type: 'turn/end', data: { turn: 0, reason: { kind: 'completed' } } },
    { seq: 2, type: 'turn/start', data: { turn: 1 } },
    { seq: 3, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ],
}
await flush(ctx, okSession2)
assert.equal(store.getMemory(good.id).trials, 2, 'a new turn is new evidence')

// --- 4. memories extracted after the outcome inherit it ---------------------
// The seed is the session's real success rate and turn count (2 completed turns
// by now), not the session-level "mostly passed" verdict, which would overstate it.
const late = store.insertMemory({ kind: 'fact', content: 'kredensial ada di env DEEPSEEK_API_KEY', importance: 6, sourceSession: 'ok-1' })
assert.equal(store.getMemory(late.id).trials, 2, 'a memory inherits the turn count of its verified session')
assert.equal(store.getMemory(late.id).score, 1, 'a memory inherits the success rate of its verified session')

// A mixed session seeds the true ratio, so new memories are not overstated.
const mixedSession = {
  id: 'mixed-1',
  snapshotEvents: () => [
    { seq: 0, type: 'turn/end', data: { reason: { kind: 'completed' } } },
    { seq: 1, type: 'turn/end', data: { reason: { kind: 'error', error: { message: 'x', code: 'X' } } } },
  ],
}
await flush(ctx, mixedSession)
const mixed = store.insertMemory({ kind: 'fact', content: 'campuran sukses dan gagal', importance: 6, sourceSession: 'mixed-1' })
assert.equal(store.getMemory(mixed.id).trials, 2)
assert.equal(store.getMemory(mixed.id).score, 0.5, 'a half-failing session must seed a 50% score, not a pass')

// --- 5. evidence shapes the score, not just a flag --------------------------
assert.equal(evidenceFactor({ trials: 0 }), 1, 'unverified memories keep neutral weight')
assert.ok(evidenceFactor({ trials: 3, score: 1 }) > evidenceFactor({ trials: 3, score: 0 }))
const now = Date.now()
const base = { importance: 8, accessCount: 0, createdAt: now }
assert.ok(
  memoryScore({ ...base, trials: 3, score: 1 }, now) > memoryScore({ ...base, trials: 0 }, now),
  'verified-success memories must outrank unverified ones',
)

// --- 6. failures get quarantined and leave recall ---------------------------
// Two failures is the configured minimum before a memory can be judged, so the
// session must fail twice (a second flush with a second failed turn).
const badSession2 = {
  id: 'bad-1',
  snapshotEvents: () => [
    { seq: 0, type: 'turn/end', data: { reason: { kind: 'error', error: { message: 'boom', code: 'X' } } } },
    { seq: 1, type: 'turn/end', data: { reason: { kind: 'error', error: { message: 'boom again', code: 'X' } } } },
  ],
}
await flush(ctx, badSession2)
assert.equal(store.getMemory(bad.id).trials, 2)
const quarantined = store.quarantineLowScore(0.34, 2)
assert.ok(quarantined >= 1, 'a repeatedly failing memory must be quarantined')
assert.equal(store.getMemory(bad.id).status, 'quarantined')
assert.equal(store.getMemory(good.id).status, 'active', 'a successful memory must stay active')

const hits = store.searchMemories('mempercepat build', { limit: 5, matchAny: true })
assert.ok(!hits.some((h) => h.id === bad.id), 'quarantined memories must not be retrievable')

// --- 7. skill synthesis only takes verified experience ----------------------
const verified = store.getVerifiedMemories(50, 0, 0.5)
assert.ok(verified.some((m) => m.id === good.id), 'verified memory must be eligible for skill synthesis')
assert.ok(!verified.some((m) => m.id === bad.id), 'failed memory must never become a skill')

// --- 8. evidence reshapes recall ordering ----------------------------------
const recall = new RecallService(store, { strategy: 'keyword', maxResults: 5, scoreThreshold: 0, timeoutMs: 1000 })
const ranked = await recall.search('pnpm test push', { maxResults: 5 })
assert.ok(ranked.length > 0 && ranked[0].id === good.id, 'the verified memory must rank first')

// --- 9. recall records actual reuse (the score's access factor) ------------
// access_count was never written by any code path, so the "more reused = more
// valuable" term in memoryScore was permanently 1 and the signal was dead.
assert.equal(store.getMemory(good.id).accessCount, 1, 'a returned hit counts as one use')
await recall.search('pnpm test push', { maxResults: 5 })
assert.equal(store.getMemory(good.id).accessCount, 2)
const before = store.getMemory(good.id).accessCount
await recall.search('kata yang sama sekali tidak ada', { maxResults: 5 })
assert.equal(store.getMemory(good.id).accessCount, before, 'a query with no hits must not count as use')
assert.ok(memoryScore(store.getMemory(good.id), now) > memoryScore({ ...store.getMemory(good.id), accessCount: 0 }, now))

store.close()
rmSync(dir, { recursive: true, force: true })
console.log('dsh-self-improved: L3 outcome check passed')
