/**
 * Verify /memory status reports the extraction counters that prove dedup works.
 *
 *   node test/status.mjs
 *
 * The counters exist because "are duplicates still being written?" is an empirical
 * question that needs repeated observation. Without them the only way to answer it
 * is to query the database by hand, which is exactly how a wrong measurement
 * (a timezone-shifted window that reported zero new duplicates) went unnoticed.
 * So the surface has to show: how many drafts were skipped, and how many of those
 * went through gray-zone arbitration and were merged.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStore } from '../lib/storage.js'
import { handleMemoryCommand } from '../lib/commands.js'

const dir = mkdtempSync(join(tmpdir(), 'dsi-status-'))
const store = new MemoryStore(dir)

// Without a stats provider the command must still work and say so plainly.
const bare = handleMemoryCommand(store, 'status')
assert.equal(bare.kind, 'success')
assert.ok(bare.text.includes('尚未运行'), 'status must admit that no pump ran yet')

const withStats = handleMemoryCommand(store, 'status', {
  stats: () => ({ sessions: 2, memories: 5, skipped: 3, arbitrated: 2, merged: 1, errors: 0 }),
})
assert.ok(withStats.text.includes('写入 5'), 'status must report memories written')
assert.ok(withStats.text.includes('跳过 3'), 'status must report drafts skipped')
assert.ok(withStats.text.includes('仲裁 2'), 'status must report arbitration attempts')
assert.ok(withStats.text.includes('合并 1'), 'status must report merges')
assert.ok(!withStats.text.includes('错误'), 'no error count when the pump was clean')

// A pump with errors must surface them rather than hide them.
const withErrors = handleMemoryCommand(store, 'status', {
  stats: () => ({ sessions: 1, memories: 0, skipped: 1, arbitrated: 0, merged: 0, errors: 2 }),
})
assert.ok(withErrors.text.includes('错误 2'), 'pump errors must be visible')

// An older stats record without the new fields must not crash the command.
const legacy = handleMemoryCommand(store, 'status', {
  stats: () => ({ sessions: 1, memories: 0, skipped: 0, errors: 0 }),
})
assert.ok(legacy.text.includes('仲裁 0') && legacy.text.includes('合并 0'), 'missing counters default to 0')

rmSync(dir, { recursive: true, force: true })
console.log('dsh-self-improved: memory status check passed')
