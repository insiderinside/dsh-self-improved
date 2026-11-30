/**
 * Verify gray-zone arbitration: when a draft is lexically close to an existing
 * memory but not close enough for the lexical guard, the LLM decides.
 *
 *   node test/arbitrate.mjs
 *
 * Measured on 400 live memories: the 0.45-0.6 band holds 78 near-duplicate pairs
 * against only 30 above 0.6, so almost all redundancy lives in that band. Reading
 * all 78 pairs showed ~4% are superset/subset - one side carries a condition, a
 * reason, or a narrower scope - and those spread across 0.458-0.538, so no
 * threshold separates them. Dropping them loses information; merging keeps it.
 *
 * The arbitration must therefore be able to MERGE, and must never lose a memory
 * when the arbiter itself fails.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStore } from '../lib/storage.js'
import { Extractor } from '../lib/extract.js'

const SCOPE = '/work/alpha'
const BASE = 'DSH 服务重启必须获得用户明确批准'
const CONDITION = '批准提示被禁用时不得自行重启服务'
const DRAFT = `${BASE}，不得擅自重启服务器`
const dirs = []
function newStore() {
  const d = mkdtempSync(join(tmpdir(), 'dsi-arb-'))
  dirs.push(d)
  return new MemoryStore(d)
}
/**
 * Run one extraction in a FRESH store whose arbiter returns `verdict`.
 * Fresh per case: a merged sentence is lexically close to the next case's draft,
 * so sharing one store lets case N silently change case N+1's verdict.
 */
async function run(verdict, { arbitrate = true, seed = true } = {}) {
  const store = newStore()
  if (seed) store.insertMemory({ kind: 'instruction', content: `${BASE}；${CONDITION}。`, importance: 9, scope: SCOPE })
  store.appendConversationSlice('s1', [
    { type: 'user', seq: 1, ts: 1, text: 'tolong konfirmasi dulu sebelum restart server', sessionId: 's1' },
  ])
  store.markPending('s1', 1)
  const calls = []
  const extractor = new Extractor(
    store,
    {
      minImportance: 3, dedup: true, batchMaxChars: 4000, timeoutMs: 5000, fallbackOnBadJson: false,
      existingContext: false, arbitrate, failureMinOccurrences: 3,
    },
    async ({ system, user }) => {
      calls.push({ system, user })
      // The extractor asks first; the arbiter is the call carrying the arbiter prompt.
      if (system.includes('仲裁器')) return verdict.startsWith('THROW') ? (() => { throw new Error('arbiter down') })() : verdict
      return JSON.stringify({ memories: [{ kind: 'instruction', content: DRAFT, importance: 8 }] })
    },
    null,
  )
  const result = await extractor.extractForSession('s1', -1, 1, SCOPE)
  const active = store.db.prepare("SELECT id,content,supersedes FROM memories WHERE status='active' AND scope=? ORDER BY created_at").all(SCOPE)
  return { calls, result, active, store }
}

// 1) Equivalent wording, no new conditions -> skip, nothing written.
{
  const { calls, result, active } = await run('{"action":"skip"}')
  assert.ok(calls.some((c) => c.system.includes('仲裁器')), 'the arbiter must actually be consulted')
  assert.ok(calls.find((c) => c.system.includes('仲裁器')).user.includes(CONDITION), 'arbiter must see the existing memory')
  assert.equal(result.arbitrated, 1, 'the draft must enter arbitration')
  assert.equal(result.memories, 0, 'a skip verdict must not write a memory')
  assert.equal(active.length, 1, 'still only the original memory')
}

// 2) The draft adds a condition -> MERGE, and the condition must survive.
//    This is the §3.5.4 failure mode: collapsing must not drop the extra clause.
{
  const merged = `${BASE}；${CONDITION}；且不得擅自重启服务器。`
  const { result, active, store } = await run(JSON.stringify({ action: 'merge', target: 1, content: merged }))
  assert.equal(result.merged, 1, 'merge verdict must be counted')
  // The superseded row leaves the active set, so exactly the merged sentence remains active.
  assert.equal(active.length, 1, 'merging collapses the pair into one active memory')
  const kept = active.map((m) => m.content)
  assert.ok(kept.some((c) => c.includes(CONDITION)), 'the rare condition must survive the merge')
  assert.ok(kept.some((c) => c.includes('不得擅自重启服务器')), 'the new condition must not be lost either')
  const mergedRow = active.find((m) => m.content === merged)
  assert.ok(mergedRow, 'the merged sentence must be stored verbatim')
  assert.ok(mergedRow.supersedes, 'the merge must record which memory it supersedes (auditable)')
  const old = store.db.prepare('SELECT status FROM memories WHERE id=?').get(mergedRow.supersedes)
  assert.equal(old.status, 'corrected', 'the superseded row is kept but marked corrected')
}

// 3) Unrelated draft -> keep, written as-is even though it is lexically close.
{
  const { result, active } = await run('{"action":"keep"}')
  assert.equal(result.merged, 0)
  assert.equal(result.memories, 1, 'a keep verdict writes the draft')
  assert.ok(active.length >= 2, 'both memories coexist')
}

// 4) A failing arbiter must never cost a memory: degrade to keep.
{
  const { result, active } = await run('THROW')
  assert.equal(result.arbitrated, 1, 'arbitration was attempted')
  assert.equal(result.memories, 1, 'arbiter failure must degrade to keep, not to drop')
  assert.ok(active.length >= 2)
}

// 5) Malformed verdicts degrade to keep rather than trusting junk.
{
  const { result } = await run('{"action":"merge","target":9,"content":"x"}')
  assert.equal(result.merged, 0, 'an out-of-range target must not be honoured')
  assert.equal(result.memories, 1)
}

// 6) The switch turns the whole thing off.
{
  let arbiterCalls = 0
  const probe = newStore()
  probe.insertMemory({ kind: 'instruction', content: `${BASE}；${CONDITION}。`, importance: 9, scope: SCOPE })
  probe.appendConversationSlice('s1', [{ type: 'user', seq: 1, ts: 1, text: 'konfirmasi dulu sebelum restart server', sessionId: 's1' }])
  probe.markPending('s1', 1)
  const extractor = new Extractor(
    probe,
    { minImportance: 3, dedup: true, batchMaxChars: 4000, timeoutMs: 5000, fallbackOnBadJson: false, existingContext: false, arbitrate: false, failureMinOccurrences: 3 },
    async ({ system }) => {
      if (system.includes('仲裁器')) { arbiterCalls++; return '{"action":"skip"}' }
      return JSON.stringify({ memories: [{ kind: 'instruction', content: DRAFT, importance: 8 }] })
    },
    null,
  )
  const result = await extractor.extractForSession('s1', -1, 1, SCOPE)
  assert.equal(arbiterCalls, 0, 'arbitrate=false must not consult the arbiter')
  assert.equal(result.arbitrated, 0)
  assert.equal(result.memories, 1, 'without arbitration the draft is written as before')
}

for (const d of dirs) rmSync(d, { recursive: true, force: true })
console.log('dsh-self-improved: gray-zone arbitration check passed')
