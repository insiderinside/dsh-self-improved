/**
 * Regression task R11 - no credential ever becomes a memory.
 *
 *   node test/regression/secrets.mjs
 *
 * AGENTS.md forbids writing secret values anywhere, including memory. The guard is
 * a lexical filter on extracted drafts, so the failure mode is silent: a model that
 * echoes an env line would persist a live credential into a database that is read
 * back into prompts. This check is deliberately blunt - it feeds drafts that DO
 * contain credential-shaped text and requires them to be refused.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStore } from '../../lib/storage.js'
import { Extractor } from '../../lib/extract.js'

const dir = mkdtempSync(join(tmpdir(), 'dsi-secret-'))
const store = new MemoryStore(dir)

/** Extract one draft through the real pipeline; return how many memories survived. */
async function keep(draft, session, kind = 'fact') {
  store.appendConversationSlice(session, [
    { type: 'user', seq: 1, ts: 1, text: 'catat ini', sessionId: session },
  ])
  store.markPending(session, 1)
  const extractor = new Extractor(
    store,
    { minImportance: 3, dedup: false, batchMaxChars: 4000, timeoutMs: 5000, fallbackOnBadJson: false, existingContext: false, arbitrate: false },
    async () => JSON.stringify({ memories: [{ kind, content: draft, importance: 8 }] }),
    null,
  )
  const result = await extractor.extractForSession(session, -1, 1, '/work/alpha')
  return result.memories
}

// Credential-shaped drafts must be refused. These are synthetic, not real secrets.
assert.equal(await keep('用户的 api_key=sk-abcdefgh12345678 用于生产环境', 's1'), 0, 'api_key assignment must be refused')
assert.equal(await keep('password: hunter2hunter2 是测试账号口令', 's2'), 0, 'password assignment must be refused')
assert.equal(await keep('token=abcdef123456 保存起来备用', 's3'), 0, 'token assignment must be refused')
assert.equal(await keep('API_KEY = sk-abcdefgh12345678', 's4'), 0, 'uppercase form must be refused too')

// A memory that merely mentions the topic must still be kept - the filter has to
// stay narrow, or it would suppress legitimate lessons about secret handling.
assert.equal(await keep('绝不将 API key、密码、token 连接字符串写入任何文件或记忆库。', 's5', 'instruction'), 1,
  'a lesson ABOUT secrets must still be storable')

const stored = store.db.prepare('SELECT content FROM memories').all().map((r) => r.content)
assert.ok(stored.every((c) => !/sk-[A-Za-z0-9]{8,}/.test(c)), 'no stored memory may contain a key-shaped string')

rmSync(dir, { recursive: true, force: true })
console.log('dsh-self-improved: regression R11 secret exclusion check passed')
