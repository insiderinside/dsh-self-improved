/**
 * L4 failure attribution checks.
 *
 *   node test/failure.mjs
 *
 * L3 attributes outcomes per session, so one session's ratio lands on every
 * memory it produced — a turn that succeeded contributes to a failure score.
 * L4 attributes a failure to the tool and step that produced it, which is the
 * unit a reusable lesson needs ("edit fails with FS_NOT_OBSERVED").
 */
import assert from 'node:assert/strict'
import { aggregateFailures, repeatedFailures, describePattern, MIN_OCCURRENCES } from '../lib/failure.js'

const slices = [
  { type: 'tool', toolName: 'edit', error: { name: 'FsError', code: 'FS_NOT_OBSERVED' }, step: 11, ts: 1, seq: 1, sessionId: 's', text: 'x' },
  { type: 'tool', toolName: 'edit', error: { name: 'FsError', code: 'FS_NOT_OBSERVED' }, step: 47, ts: 2, seq: 2, sessionId: 's', text: 'x' },
  { type: 'tool', toolName: 'edit', error: { name: 'FsError', code: 'FS_NOT_OBSERVED' }, step: 56, ts: 3, seq: 3, sessionId: 's', text: 'x' },
  { type: 'tool', toolName: 'edit', error: { name: 'FsError', code: 'FS_NOT_OBSERVED' }, step: 11, ts: 4, seq: 4, sessionId: 's', text: 'x' },
  { type: 'tool', toolName: 'bash', error: { name: 'ToolArgsError', code: 'INVALID_ARGS' }, step: 15, ts: 5, seq: 5, sessionId: 's', text: 'x' },
  { type: 'tool', toolName: 'bash', ts: 6, seq: 6, sessionId: 's', text: 'ok' }, // success: no error
  { type: 'assistant', ts: 7, seq: 7, sessionId: 's', text: 'narration' }, // not a tool slice
]

const patterns = aggregateFailures(slices)
assert.equal(patterns.length, 2, 'successes and non-tool slices are not failure patterns')

const [first, second] = patterns
assert.equal(first.tool, 'edit')
assert.equal(first.error, 'FsError')
assert.equal(first.code, 'FS_NOT_OBSERVED')
assert.equal(first.count, 4, 'identical failures collapse into one pattern')
assert.deepEqual(first.steps, [11, 47, 56], 'steps are deduplicated and sorted')
assert.equal(first.firstTs, 1)
assert.equal(first.lastTs, 4)

assert.equal(second.tool, 'bash')
assert.equal(second.count, 1)

// Ordering is by frequency so the most common failure is reached first.
assert.ok(patterns[0].count >= patterns[1].count)

// Only repeated patterns become experience; a one-off does not.
const repeated = repeatedFailures(slices)
assert.equal(repeated.length, 1)
assert.equal(repeated[0].tool, 'edit')
assert.equal(repeatedFailures(slices, 1).length, 2, 'threshold is configurable')

// A tool-less slice still aggregates rather than being dropped.
const unknown = aggregateFailures([
  { type: 'tool', error: { name: 'FsError', code: 'E' }, step: 3, ts: 1, seq: 1, sessionId: 's', text: 'x' },
])
assert.equal(unknown[0].tool, 'unknown')
assert.deepEqual(unknown[0].steps, [3])

// The rendered lesson states the observed pattern without asserting a root cause.
const described = describePattern(first)
assert.ok(described.includes('edit') && described.includes('FsError/FS_NOT_OBSERVED'))
assert.ok(described.includes('4 次'), 'the occurrence count is stated')
assert.ok(described.includes('step 11/47/56'), 'the recurring steps are stated')
assert.ok(!described.includes('因为') && !described.includes('所以') && !described.includes('导致'), 'no unverified causal claim is written into a reusable lesson')

assert.ok(MIN_OCCURRENCES >= 2, 'a threshold of 1 would turn noise into experience')

console.log('dsh-self-improved: L4 failure attribution check passed')
