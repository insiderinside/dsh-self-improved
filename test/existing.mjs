/**
 * Verify the extractor is shown same-scope existing memories so it can judge
 * semantic duplicates itself.
 *
 *   node test/existing.mjs
 *
 * Lexical thresholds cannot spot the same rule re-extracted in different words:
 * the twelve live "restart needs approval" memories measure 0.06-0.85 Jaccard
 * while embeddings are unavailable here. Judging semantic equivalence is what an
 * LLM is good at, so the candidates are handed to it. The scope filter matters:
 * identical content in another scope means the lesson also holds in that project,
 * which is new knowledge rather than a duplicate.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStore } from '../lib/storage.js'
import { Extractor } from '../lib/extract.js'

const dir = mkdtempSync(join(tmpdir(), 'dsi-existing-'))
const store = new MemoryStore(dir)

/** Run one extraction over a single slice and return the prompt the model saw. */
async function promptFor(slices, settings, scope = '/work/alpha', session = 's1') {
  store.appendConversationSlice(session, slices)
  store.markPending(session, 1) // every call passes exactly one slice, at seq 1
  let prompt = ''
  const extractor = new Extractor(
    store,
    { minImportance: 3, dedup: false, batchMaxChars: 4000, timeoutMs: 5000, fallbackOnBadJson: false, ...settings },
    async ({ user }) => { prompt = user; return JSON.stringify({ memories: [] }) },
    null,
  )
  await extractor.extractForSession(session, -1, 1, scope)
  return prompt
}

const settings = { existingContext: true, existingContextLimit: 10 }

// MARKER tokens make "did this memory reach the prompt" decidable without the
// batch text accidentally satisfying the assertion.
store.insertMemory({ kind: 'instruction', content: '部署 nginx 必须使用 ansible playbook 发布 ZZALPHA', importance: 8, scope: '/work/alpha' })
store.insertMemory({ kind: 'instruction', content: '部署 nginx 发布必须使用 terraform module ZZBBETA', importance: 8, scope: '/work/beta' })
store.insertMemory({ kind: 'instruction', content: '部署 nginx 全程使用 kubectl 发布 ZZUNSCOPED', importance: 8, scope: '' })

const alpha = await promptFor(
  [{ type: 'user', seq: 1, ts: 1, text: 'nginx ansible playbook 发布流程', sessionId: 's1' }],
  settings,
)
const block = alpha.slice(alpha.indexOf('【已存在的记忆'))
assert.ok(alpha.includes('【已存在的记忆'), 'existing-memory block must reach the extractor')
assert.ok(block.includes('ZZALPHA'), 'same-scope memory must be listed')
assert.ok(!block.includes('ZZBBETA'), 'different-scope memory must NOT be listed (it is new knowledge there)')
assert.ok(block.includes('ZZUNSCOPED'), 'unscoped memory is universal and must be listed')
// Without the nuance clause the model may drop a genuinely new condition just
// because the topic already exists - the §3.5.4 failure mode.
assert.ok(block.includes('没有的'), 'the rule must tell the model to keep conditions that are missing above')

// The candidate list is bounded so a large memory store cannot flood the prompt.
for (let i = 0; i < 20; i++) {
  store.insertMemory({ kind: 'fact', content: `nginx 部署细节记录 ${i} ZZCROWD`, importance: 5, scope: '/work/alpha' })
}
const capped = await promptFor(
  [{ type: 'user', seq: 1, ts: 1, text: 'nginx 部署', sessionId: 's2' }],
  { existingContext: true, existingContextLimit: 3 },
  '/work/alpha',
  's2',
)
const cappedBlock = capped.slice(capped.indexOf('【已存在的记忆'))
const listed = cappedBlock.split('\n').filter((line) => line.startsWith('- [')).length
assert.equal(listed, 3, `existingContextLimit must cap the list, got ${listed}`)

// The feature is switchable from cordis.yml.
const off = await promptFor(
  [{ type: 'user', seq: 1, ts: 1, text: 'nginx 部署', sessionId: 's3' }],
  { existingContext: false, existingContextLimit: 10 },
  '/work/alpha',
  's3',
)
assert.ok(!off.includes('【已存在的记忆'), 'existingContext=false must omit the block entirely')

rmSync(dir, { recursive: true, force: true })
console.log('dsh-self-improved: existing-memory context check passed')
