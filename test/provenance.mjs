/**
 * L4 provenance checks (traceability of a retained change back to its evidence).
 *
 *   node test/provenance.mjs
 *
 * Paper §3.5.4: "A credible evaluation must connect each retained change to the
 * evidence that produced it, its later use, and its effects on both new and
 * previously solved tasks." Effects are L3 (score/trials) and validity range is
 * L4 #2 (scope); this covers the missing third leg — the evidence that produced
 * the change — so a memory can be audited without re-deriving it by hand.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { MemoryStore } from '../lib/storage.js'
import { Extractor } from '../lib/extract.js'
import { installCapture } from '../lib/capture.js'
import { handleMemoryCommand } from '../lib/commands.js'

const dir = mkdtempSync(join(tmpdir(), 'dsi-prov-'))
const store = new MemoryStore(dir)

// A manual write (correction, synthesized skill) has no conversational evidence.
const manual = store.insertMemory({ kind: 'fact', content: 'fakta yang ditulis manual' })
assert.equal(manual.evidenceFrom, 0, 'a manual memory records no evidence start')
assert.equal(manual.evidenceTo, 0, 'a manual memory records no evidence end')

// Capture real slices for a session, then extract from a known range.
const handlers = new Map()
installCapture(
  { on: (name, fn) => handlers.set(name, fn) },
  {
    appendConversationSlice: (id, records) => store.appendConversationSlice(id, records),
    markPending: (id, seq, scope) => store.markPending(id, seq, scope),
  },
  { enabled: () => true },
)
const sessionId = 'sess-prov'
const events = [
  { seq: 0, type: 'user/message', time: 1, data: { content: 'deploy gagal di langkah ini' } },
  { seq: 1, type: 'tool/result', time: 2, data: { turn: 1, step: 1, error: { name: 'WebError', code: 'WEB_UNSUPPORTED_CONTENT_TYPE' }, message: { source: { callId: 'c1' }, content: [{ type: 'text', text: 'unsupported' }] } } },
  { seq: 2, type: 'assistant/message', time: 3, data: { turn: 1, step: 1, content: 'coba lagi' } },
]
await handlers.get('session/flush')({ id: sessionId, header: { cwd: '/work/prov' }, snapshotEvents: () => events })

const fake = async () => JSON.stringify({ memories: [{ kind: 'instruction', content: 'periksa tipe konten sebelum fetch', importance: 8 }] })
const extractor = new Extractor(
  store,
  { enabled: true, minImportance: 3, dedup: false, batchMaxChars: 4000, timeoutMs: 5000, fallbackOnBadJson: false, failureMinOccurrences: 3 },
  fake,
  null,
)
const pumped = await extractor.pump()
assert.equal(pumped.memories, 1, 'one memory is extracted')

const learned = store.listMemories({ limit: 10 }).find((m) => m.content.includes('tipe konten'))
assert.ok(learned, 'the extracted memory exists')
assert.equal(learned.sourceSession, sessionId, 'provenance records the originating session')
assert.equal(learned.scope, '/work/prov', 'provenance records the validity scope')
// The stored pair is the extraction cursor (half-open on the left), so the
// first batch of a session starts at -1 rather than fabricating a 0 that would
// re-read differently. Assert the property that matters instead of the sentinel:
// the recorded bounds must resolve back to the exact batch they came from.
assert.ok(learned.evidenceTo > learned.evidenceFrom, 'the recorded range is non-empty')
assert.equal(learned.evidenceTo, 2, 'the cursor end is the batch watermark')
const replay = store.readSlices(learned.sourceSession, learned.evidenceFrom, learned.evidenceTo)
assert.deepEqual(
  replay.map((s) => s.seq),
  [0, 1, 2],
  'the recorded bounds replay the exact batch of slices that produced the memory',
)

// The recorded range must actually locate the evidence again — this is the whole
// point: an auditor can re-read what produced the memory instead of guessing.
const evidence = store.readSlices(learned.sourceSession, learned.evidenceFrom, learned.evidenceTo)
assert.ok(evidence.length > 0, 'the recorded range resolves to real slices')
assert.ok(
  evidence.some((s) => s.type === 'tool' && s.error?.code === 'WEB_UNSUPPORTED_CONTENT_TYPE'),
  'the evidence contains the failure the memory was derived from',
)

// /memory why surfaces the chain, and does not pretend a manual write has one.
// The command service passes rawInput without the "/memory" prefix
// (packages/interaction/commands/src/index.ts:108 slices it off).
const why = handleMemoryCommand(store, `why ${learned.id}`)
assert.equal(why.kind, 'success')
assert.ok(why.text.includes(sessionId), 'why reports the source session')
assert.ok(why.text.includes('[0, 2]'), 'why reports the resolved evidence range')
assert.ok(why.text.includes('/work/prov'), 'why reports the validity scope')

const whyManual = handleMemoryCommand(store, `why ${manual.id}`)
assert.equal(whyManual.kind, 'success')
assert.ok(whyManual.text.includes('无对话出处'), 'a manual memory is reported as having no conversational evidence')

const whyMissing = handleMemoryCommand(store, 'why nope')
assert.equal(whyMissing.kind, 'error', 'an unknown id is an error, not a silent empty report')

// Legacy databases predate the provenance columns; the ALTER migration must add them.
store.close()
const legacyDir = mkdtempSync(join(tmpdir(), 'dsi-prov-legacy-'))
const legacy = new DatabaseSync(join(legacyDir, 'memory.db'))
legacy.exec(`
  CREATE TABLE memories (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL, content TEXT NOT NULL,
    importance INTEGER NOT NULL DEFAULT 5, access_count INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'active', supersedes TEXT
  ) STRICT;
  INSERT INTO memories (id, kind, content, importance, access_count, created_at, updated_at, status)
    VALUES ('old1', 'fact', 'memori lama', 6, 0, 1, 1, 'active');
`)
legacy.close()

const migrated = new MemoryStore(legacyDir)
const old = migrated.getMemory('old1')
assert.ok(old, 'a legacy row survives the migration')
assert.equal(old.evidenceFrom, 0, 'a legacy row migrates to an empty evidence range')
assert.equal(old.evidenceTo, 0)
migrated.close()

rmSync(dir, { recursive: true, force: true })
rmSync(legacyDir, { recursive: true, force: true })
console.log('dsh-self-improved: L4 provenance check passed')
