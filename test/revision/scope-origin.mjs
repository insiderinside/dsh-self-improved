/**
 * Agent System Revision 1 - cross-scope recall hits carry their origin.
 *
 *   node test/revision/scope-origin.mjs
 *
 * NOT part of the frozen regression set. The frozen set (test/regression/tasks.json)
 * judges whether a revision broke something that already worked; this file is the
 * separate evidence that the revision does what it claims. Promoting it into the
 * frozen set is a deliberate act that needs the task set re-frozen and re-approved.
 *
 * The problem it addresses is named by the paper §3.5.4 as its own failure cause:
 * "applies a sound lesson outside its valid scope". scopeRank already demotes hits
 * from another working directory, but demotion is silent - the injected line looked
 * identical whether the lesson came from this project or a different one, so nothing
 * told the model the lesson might not apply here.
 *
 * What this can and cannot show: it proves the origin reaches the prompt. It cannot
 * show the model then respects the label. That is the same gap as "prompt sent is not
 * duplicates gone", and it is why the revision is recorded with an explicit
 * uncertainty rather than as a demonstrated behaviour change.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStore } from '../../lib/storage.js'
import { renderRecallBlock } from '../../lib/recall.js'
import { installRecallInjection } from '../../lib/inject.js'

const hit = (scope, content) => ({ kind: 'instruction', content, importance: 8, scope })

// --- Part A: the render function's contract -------------------------------------

const OTHER = '/work/finance'
const CURRENT = '/work/warehouse'
const crossScope = '主数据列的筛选必须改为下拉 select'

// A hit from another scope must name where it came from.
{
  const block = renderRecallBlock([hit(OTHER, crossScope)], 5, CURRENT)
  assert.ok(block.includes(crossScope), 'the memory content must still be rendered')
  assert.ok(block.includes(OTHER), 'a cross-scope hit must name its origin scope')
}

// Same scope and unscoped (universal) hits stay unannotated: annotating the common
// case would add noise to every line and bury the one line that matters.
{
  const same = renderRecallBlock([hit(CURRENT, '同范围经验')], 5, CURRENT)
  assert.ok(!same.includes('来自工作范围'), 'same-scope hits must not be annotated')
  const universal = renderRecallBlock([hit('', '通用经验')], 5, CURRENT)
  assert.ok(!universal.includes('来自工作范围'), 'unscoped memories are universal and must not be annotated')
}

// A caller that omits the scope renders exactly as before - the L4 change must not
// silently alter output for callers that never opted in.
{
  const withScope = renderRecallBlock([hit(OTHER, crossScope)], 5)
  const legacy = `【相关记忆】\n- [指令] ${crossScope}（重要度 8/10）`
  assert.equal(withScope, legacy, 'omitting currentScope must preserve the previous rendering')
}

// Annotation must not reorder, drop, or truncate differently.
{
  const hits = [hit(OTHER, 'A'), hit(CURRENT, 'B'), hit('', 'C'), hit('/work/other2', 'D')]
  const block = renderRecallBlock(hits, 5, CURRENT)
  const order = ['A', 'B', 'C', 'D'].map((t) => block.indexOf(t))
  assert.deepEqual(order, [...order].sort((a, b) => a - b), 'annotation must not reorder hits')
  assert.equal(renderRecallBlock(hits, 2, CURRENT).split('\n').length, 3, 'maxHits must still cap the block')
  assert.equal(renderRecallBlock([], 5, CURRENT), '', 'no hits must still render nothing')
}

// --- Part B: the wiring actually passes the scope ------------------------------

// Part A would still pass if inject.js never passed currentScope, which is exactly
// the kind of gap a pure-function test misses. So drive the real pre-step handler.
{
  const dir = mkdtempSync(join(tmpdir(), 'dsi-scopeorigin-'))
  const store = new MemoryStore(dir)
  let handler = null
  const ctx = { on: (name, fn) => { if (name === 'agent/pre-step') handler = fn; } }
  const seen = []
  const recall = {
    search: async (query, options) => {
      seen.push(options.scope)
      return [hit(OTHER, crossScope), hit(CURRENT, '本范围经验')]
    },
  }
  installRecallInjection(ctx, recall, { enabled: () => true, maxHits: 5, maxChars: 4000, debug: false })
  assert.ok(handler, 'the pre-step handler must be registered')

  // Built as a plain user message rather than via createUserMessage: that factory
  // needs a full content/source object and returns a role-only message from a bare
  // string, which lastUserText() then skips as empty.
  const decision = {
    kind: 'enter',
    messages: [{ role: 'user', content: [{ type: 'text', text: '主数据筛选怎么配？' }] }],
  }
  const out = await handler(
    { step: 1, agent: { session: { header: { cwd: CURRENT } } } },
    async () => decision,
  )

  assert.deepEqual(seen, [CURRENT], 'the search must receive the session working directory')
  const injected = out.messages[out.messages.length - 1]
  // Read the prompt text itself. Serialising the whole message would double every
  // string, because the block is carried both as content and as a source section.
  const text = injected.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n')
  assert.ok(text.includes(OTHER), 'the cross-scope origin must reach the injected prompt')
  assert.ok(text.includes('来自工作范围'), 'the injected prompt must carry the origin label')
  // The same-scope line in the very same block must stay unannotated, proving the
  // label is per-hit and not a blanket header.
  assert.equal(text.split('来自工作范围').length - 1, 1, 'exactly one line may be annotated')
  assert.ok(text.includes('本范围经验') && !text.includes(`本范围经验（来自工作范围`), 'same-scope line stays bare')

  // The annotation consumes budget, so the maxChars guard must still fire and still
  // say so. This is the one real cost of the revision; leaving it unchecked would let
  // the cost be forgotten while the benefit is recorded.
  const tiny = mkdtempSync(join(tmpdir(), 'dsi-scopeorigin-tiny-'))
  const tinyStore = new MemoryStore(tiny)
  let tinyHandler = null
  const tinyCtx = { on: (name, fn) => { if (name === 'agent/pre-step') tinyHandler = fn; } }
  installRecallInjection(tinyCtx, {
    search: async () => [hit(OTHER, 'x'.repeat(400))],
  }, { enabled: () => true, maxHits: 5, maxChars: 120, debug: false })
  const tinyOut = await tinyHandler(
    { step: 1, agent: { session: { header: { cwd: CURRENT } } } },
    async () => ({ kind: 'enter', messages: [{ role: 'user', content: [{ type: 'text', text: '查询' }] }] }),
  )
  const tinyText = tinyOut.messages[tinyOut.messages.length - 1].content
    .filter((b) => b.type === 'text').map((b) => b.text).join('\n')
  assert.ok(tinyText.includes('已截断'), 'a block over maxChars must still be truncated and marked')
  assert.ok(tinyText.length < 200, 'truncation must still hold the block near maxChars')
  tinyStore.close()
  rmSync(tiny, { recursive: true, force: true })

  store.close()
  rmSync(dir, { recursive: true, force: true })
}

console.log('dsh-self-improved: revision 1 scope-origin check passed')
