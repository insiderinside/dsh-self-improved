/**
 * M19.2: synthesized skills must not collide with the user's skill namespace.
 *
 *   node test/revision/skill-collision.mjs
 *
 * `~/.dsh/skills` holds the user's own hand-written SOPs, and synthesized skill names are
 * derived from content — so a name collision means the same knowledge is already captured
 * by a skill the user owns. The writer used to treat that as a naming problem and append
 * `-2`, `-3` … up to `-19`. The result is measured in production: 12 such directories, and
 * two of them (`dsi-catra-pre-push-ci-gate` and its `-2`) declare the *same* frontmatter
 * `name`, 11 minutes apart, so which one a loader picks is no longer defined.
 *
 * The fix keeps the "never overwrite a skill we did not write" property and drops the
 * suffixing: an unowned name is skipped with a stated reason, and the plugin's own name is
 * updated in place instead of piling up copies.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStore } from '../../lib/storage.js'
import { SKILL_OWNER_FILE } from '../../lib/inherit.js'
import { synthesizeSkills, countSynthesizedSkills } from '../../lib/evolve.js'

const dirs = []
const tmp = (tag) => {
  const d = mkdtempSync(join(tmpdir(), `dsi-collide-${tag}-`))
  dirs.push(d)
  return d
}

/**
 * A store holding one memory, so synthesis has an input to work from.
 *
 * @param dir - Store directory.
 * @returns The opened store.
 */
function seededStore(dir) {
  const store = new MemoryStore(dir)
  store.insertMemory({ kind: 'instruction', content: '推 main 前本地跑等价 CI 门禁并全绿', importance: 9, scope: '' })
  return store
}

/** A skill file the model would return, named to collide with a real user skill. */
const SKILL_TEXT = [
  '---',
  'name: catra-pre-push-ci-gate',
  'description: 推 main 前本地跑等价 CI 门禁并全绿',
  'whenToUse: 在 catra 仓库准备推送 main 前',
  '---',
  '',
  '# 推送前门禁',
  '',
  '1. 跑等价 CI，全绿再推。',
  '',
].join('\n')

const settings = { enabled: true, prefix: 'dsi-', maxSkills: 100, minImportance: 1, verifiedOnly: false }
const llm = async () => SKILL_TEXT

// --- an unowned name is skipped, not suffixed --------------------------------------
{
  const root = tmp('unowned')
  const userDir = join(root, 'dsi-catra-pre-push-ci-gate')
  mkdirSync(userDir, { recursive: true })
  const userText = '---\nname: dsi-catra-pre-push-ci-gate\ndescription: 我自己写的\n---\n\n# 我的版本\n'
  writeFileSync(join(userDir, 'SKILL.md'), userText, 'utf8')
  const before = readFileSync(join(userDir, 'SKILL.md'))

  const written = await synthesizeSkills(seededStore(tmp('store')), llm, settings, root)
  assert.equal(written, 0, 'the plugin must not add a skill next to one it does not own')
  assert.ok(
    !existsSync(join(root, 'dsi-catra-pre-push-ci-gate-2')),
    'the suffix fallback must be gone: a second directory declaring the same name is worse than no write',
  )
  assert.deepEqual(
    readFileSync(join(userDir, 'SKILL.md')),
    before,
    "the user's skill file must be byte-identical",
  )
  assert.deepEqual(readdirSync(root), ['dsi-catra-pre-push-ci-gate'], 'nothing else may be created')
}

// --- the plugin's own name is updated in place -------------------------------------
{
  const root = tmp('owned')
  const ownDir = join(root, 'dsi-catra-pre-push-ci-gate')
  mkdirSync(ownDir, { recursive: true })
  writeFileSync(join(ownDir, 'SKILL.md'), '---\nname: dsi-catra-pre-push-ci-gate\n---\n\n旧内容\n', 'utf8')
  writeFileSync(join(ownDir, SKILL_OWNER_FILE), '{"owner":"dsh-self-improved"}\n', 'utf8')

  const written = await synthesizeSkills(seededStore(tmp('store')), llm, settings, root)
  assert.equal(written, 1, 'updating our own skill is a successful synthesis')
  assert.ok(!existsSync(join(root, 'dsi-catra-pre-push-ci-gate-2')), 'no copy for a name we own')
  assert.match(readFileSync(join(ownDir, 'SKILL.md'), 'utf8'), /推 main 前本地跑等价 CI 门禁并全绿/)
  assert.ok(!/旧内容/.test(readFileSync(join(ownDir, 'SKILL.md'), 'utf8')), 'the owned file is replaced, not appended to')
  assert.equal(countSynthesizedSkills('dsi-', root), 1, 'one owned skill, not two')
}

// --- a free name still writes normally ---------------------------------------------
{
  const root = tmp('fresh')
  const written = await synthesizeSkills(seededStore(tmp('store')), llm, settings, root)
  assert.equal(written, 1)
  assert.ok(existsSync(join(root, 'dsi-catra-pre-push-ci-gate', 'SKILL.md')))
  assert.ok(existsSync(join(root, 'dsi-catra-pre-push-ci-gate', SKILL_OWNER_FILE)), 'a new skill carries its ownership marker')
  assert.equal(countSynthesizedSkills('dsi-', root), 1)
}

// --- the maxSkills gate still stops synthesis --------------------------------------
{
  const root = tmp('max')
  const store = seededStore(tmp('store'))
  const capped = { ...settings, maxSkills: 1 }
  assert.equal(await synthesizeSkills(store, llm, capped, root), 1)
  const other = '---\nname: another-one\ndescription: x\n---\n\n# x\n'
  assert.equal(await synthesizeSkills(store, async () => other, capped, root), 0, 'the cap must hold')
  assert.equal(countSynthesizedSkills('dsi-', root), 1)
  store.close()
}

for (const d of dirs) rmSync(d, { recursive: true, force: true })
console.log('dsh-self-improved: revision 6 skill-collision check passed')
