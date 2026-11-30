/**
 * Behavior check for lib/capture.js against both Session event APIs.
 *
 *   node test/check.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { installCapture } from '../lib/capture.js'

/** Drive one flush through a fake ctx and report what the store received. */
async function run(session) {
  const listeners = new Map()
  const appended = []
  const pending = []
  const ctx = { on: (name, fn) => listeners.set(name, fn) }
  const store = {
    appendConversationSlice: (id, records) => appended.push([id, records]),
    markPending: (id, seq) => pending.push([id, seq]),
  }
  installCapture(ctx, store, { enabled: () => true })
  await listeners.get('session/flush')(session)
  return { appended, pending }
}

const events = [
  { seq: 0, type: 'turn/start', time: 1, data: {} },
  { seq: 1, type: 'user/message', time: 2, data: { content: [{ type: 'text', text: 'halo' }] } },
  { seq: 2, type: 'assistant/message', time: 3, data: { message: { content: [{ type: 'text', text: 'hai' }] } } },
  { seq: 3, type: 'tool/call', time: 4, data: {} },
]

// The 0.1.5 runtime: Session has no `events`, only snapshotEvents().
const modern = await run({ id: 's1', snapshotEvents: () => events })
assert.deepEqual(modern.appended, [[
  's1',
  [
    { type: 'user', seq: 1, ts: 2, text: 'halo', sessionId: 's1' },
    { type: 'assistant', seq: 2, ts: 3, text: 'hai', sessionId: 's1' },
  ],
]])
assert.deepEqual(modern.pending, [['s1', 2]])

// The 0.1.0 runtime keeps the plain `events` getter.
const legacy = await run({ id: 's2', events })
assert.deepEqual(legacy.appended[0][1].map((r) => r.text), ['halo', 'hai'])

// A second flush of the same session writes nothing new.
const listeners = new Map()
let calls = 0
const ctx = { on: (name, fn) => listeners.set(name, fn) }
installCapture(ctx, { appendConversationSlice: () => { calls += 1 }, markPending: () => {} }, { enabled: () => true })
const session = { id: 's3', snapshotEvents: () => events }
await listeners.get('session/flush')(session)
await listeners.get('session/flush')(session)
assert.equal(calls, 1)

// tool/result text is nested in block.content[] (DSH ToolResultBlock), not block.text.
// Reading only block.text silently dropped every tool result from the whole archive.
// tool-call blocks carry the action (name + raw arguments) and structured errors
// come from the event's `error` field, so L4 adaptation has action evidence.
const toolEvents = [
  { seq: 0, type: 'assistant/message', time: 1, data: { message: { content: [{ type: 'text', text: 'jalankan test' }, { type: 'tool-call', id: 'c1', name: 'bash', arguments: '{"command":"pnpm test"}' }] } } },
  { seq: 1, type: 'tool/result', time: 2, data: { turn: 0, step: 1, message: { role: 'user', content: [{ type: 'tool-result', toolCallId: 'c1', content: [{ type: 'text', text: 'Tests 12 passed' }], isError: false }] } } },
  { seq: 2, type: 'tool/result', time: 3, data: { turn: 0, step: 2, message: { role: 'user', content: [{ type: 'tool-result', toolCallId: 'c2', content: [{ type: 'text', text: 'command failed' }], isError: true }] }, error: { name: 'ShellError', code: 'EXIT_1' } } },
]
const toolRun = await run({ id: 's4', snapshotEvents: () => toolEvents })
assert.deepEqual(toolRun.appended[0][1].map((r) => [r.type, r.text]), [
  ['assistant', 'jalankan test'],
  ['tool', 'Tests 12 passed'],
  ['tool', 'command failed'],
])
assert.deepEqual(toolRun.appended[0][1][0].toolCalls, [{ name: 'bash', args: '{"command":"pnpm test"}' }])
assert.deepEqual(toolRun.appended[0][1][2].error, { name: 'ShellError', code: 'EXIT_1' })
assert.equal(toolRun.appended[0][1][1].error, undefined, 'a successful tool result carries no error')

// An assistant turn with only tool calls (no prose) still records the action.
const bareCall = await run({
  id: 's5',
  snapshotEvents: () => [{ seq: 0, type: 'assistant/message', time: 1, data: { message: { content: [{ type: 'tool-call', id: 'c9', name: 'read', arguments: '{"file_path":"a.ts"}' }] } } }],
})
assert.deepEqual(bareCall.appended[0][1].map((r) => [r.type, r.text, r.toolCalls.length]), [['assistant', '', 1]])

// seq 0 must not be dropped by the write-ahead cursor (it starts at -1, not 0).
assert.ok(toolRun.appended[0][1].some((r) => r.seq === 0), 'seq 0 must be captured')

console.log('dsh-self-improved: capture check passed')

// The settings scope must never call load() unguarded: 0.1.5 has no load().
const clientSource = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const unguardedLoad = clientSource.split('\n').filter((line) => /scope\.load\(\)/.test(line) && !/typeof scope\.load/.test(line))
assert.deepEqual(unguardedLoad, [], 'unguarded scope.load() calls: ' + unguardedLoad.join(' | '))
console.log('dsh-self-improved: client scope check passed')
