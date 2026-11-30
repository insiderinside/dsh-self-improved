/**
 * Verify the extraction prompt carries action and failure evidence, not just prose.
 *
 *   node test/prompt.mjs
 *
 * Before this, renderPrompt only emitted `s.text`, so an execution-only turn
 * (tool call with no assistant prose) reached the extractor as an empty line and
 * a failed command's structured error never reached it at all.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStore } from '../lib/storage.js'
import { Extractor } from '../lib/extract.js'

const dir = mkdtempSync(join(tmpdir(), 'dsi-prompt-'))
const store = new MemoryStore(dir)
store.appendConversationSlice('s1', [
  { type: 'user', seq: 1, ts: 1, text: 'jalankan test', sessionId: 's1' },
  { type: 'assistant', seq: 2, ts: 2, text: '', sessionId: 's1', toolCalls: [{ name: 'bash', args: '{"command":"pnpm test"}' }] },
  { type: 'tool', seq: 3, ts: 3, text: 'Tests 12 passed', sessionId: 's1' },
  { type: 'tool', seq: 4, ts: 4, text: 'command failed', sessionId: 's1', error: { name: 'ShellError', code: 'EXIT_1' } },
])
store.markPending('s1', 4)

let prompt = ''
const extractor = new Extractor(
  store,
  { minImportance: 3, dedup: false, batchMaxChars: 4000, timeoutMs: 5000, fallbackOnBadJson: false },
  async ({ user }) => { prompt = user; return JSON.stringify({ memories: [] }) },
  null,
)
await extractor.extractForSession('s1', 0, 4)

assert.ok(prompt.includes('bash') && prompt.includes('pnpm test'), 'tool name and raw arguments must reach the extractor')
assert.ok(prompt.includes('Tests 12 passed'), 'tool result text must reach the extractor')
assert.ok(prompt.includes('ShellError/EXIT_1'), 'structured tool failure must reach the extractor')

// A single huge argument must be clipped, so one verbose JSON payload cannot
// consume the extraction budget and hide the rest of the session.
store.appendConversationSlice('s2', [
  { type: 'assistant', seq: 1, ts: 1, text: '', sessionId: 's2', toolCalls: [{ name: 'bash', args: JSON.stringify({ command: 'x'.repeat(5000) }) }] },
])
store.markPending('s2', 1)
let longPrompt = ''
const bound = new Extractor(
  store,
  { minImportance: 3, dedup: false, batchMaxChars: 8000, timeoutMs: 5000, fallbackOnBadJson: false },
  async ({ user }) => { longPrompt = user; return JSON.stringify({ memories: [] }) },
  null,
)
await bound.extractForSession('s2', 0, 1)
assert.ok(longPrompt.length < 1000, `a 5000-char argument must be clipped, got ${longPrompt.length}`)

// The rendered prompt as a whole still honours batchMaxChars.
store.appendConversationSlice('s3', Array.from({ length: 60 }, (_, i) => (
  { type: 'user', seq: i + 1, ts: i + 1, text: `pesan ${i} ${'y'.repeat(50)}`, sessionId: 's3' }
)))
store.markPending('s3', 60)
let capped = ''
const cap = new Extractor(
  store,
  { minImportance: 3, dedup: false, batchMaxChars: 500, timeoutMs: 5000, fallbackOnBadJson: false },
  async ({ user }) => { capped = user; return JSON.stringify({ memories: [] }) },
  null,
)
await cap.extractForSession('s3', 0, 60)
assert.ok(capped.length <= 500 + 200, `rendered prompt must respect batchMaxChars, got ${capped.length}`)
assert.ok(capped.includes('中间省略'), 'an oversized prompt must be truncated in the middle')

store.close()
rmSync(dir, { recursive: true, force: true })
console.log('dsh-self-improved: extract prompt check passed')
