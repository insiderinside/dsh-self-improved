/**
 * L5 recursive inheritance: a verifiable manifest of the improvement state.
 *
 * L1-L4 improve one running instance. L5 is the step where that improvement survives
 * the instance: a successor starts from the accumulated state instead of from nothing,
 * and can be improved further in turn. This module builds, verifies, and adopts that
 * artifact.
 *
 * Three properties make it inheritance rather than a backup:
 *
 * - **The revision ledger travels with the knowledge, including reverted entries.** A
 *   successor that inherits only successes will re-propose the changes that already
 *   failed and were already undone. Carrying `reverted` revisions with their gate
 *   results is what makes the transfer recursive rather than a state copy.
 * - **The lineage is a digest chain.** `parent` is the manifest this one succeeds in the
 *   same store and `adoptedFrom` the manifest whose state was incorporated from another
 *   instance, so both continuity and cross-instance descent are checkable, not asserted.
 * - **The whole artifact is tamper-evident.** `digest` covers every other field, the same
 *   discipline the frozen regression task set uses.
 *
 * Adoption is additive and non-destructive by design: it never overwrites a memory, a
 * revision, or a skill. A local skill with the same name is reported as a conflict
 * instead of being replaced, because the skills in the skills directory are mostly the
 * user's own work, not plugin output.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { SIMILARITY_THRESHOLD, similarityOfTokens, tokensOf, scopeCovers } from './storage.js';
import { SENSITIVE_RE } from './extract.js';

/** Identifies a manifest as an inheritance artifact of this plugin. */
export const MANIFEST_KIND = 'dsh-self-improved/inheritance';
/** Manifest layout version; bump only on a breaking field change. */
export const MANIFEST_VERSION = 1;
/** Marks a skill directory as written by this plugin rather than by the user. */
export const SKILL_OWNER_FILE = '.dsh-self-improved.json';
/** Where an inherited memory records where it came from. */
export const INHERIT_SOURCE_PREFIX = 'inherit:';

/** Deterministic JSON: object keys in insertion order, arrays pre-sorted by the caller. */
function stableJson(value) {
    return JSON.stringify(value);
}
/**
 * Content digest of a manifest.
 *
 * Covers every field except `digest` itself, so any edit to a memory, a revision, or a
 * gate result changes the digest and `verifyManifest` reports it.
 *
 * @param manifest - Manifest without a `digest` field, or with a stale one.
 * @returns `sha256:<hex>`.
 */
export function digestManifest(manifest) {
    const { digest: _ignored, ...rest } = manifest;
    return `sha256:${createHash('sha256').update(stableJson(rest)).digest('hex')}`;
}
/**
 * Recomputes the digest and compares it with the stored one.
 *
 * @returns `{ ok, expected, actual }`; `expected` is absent when the manifest carries no
 *   digest at all.
 */
export function verifyManifest(manifest) {
    const actual = digestManifest(manifest);
    return { ok: manifest.digest === actual, expected: manifest.digest, actual };
}
/** The names this plugin wrote, identified by the ownership marker rather than by prefix. */
export function readOwnedSkills(skillsRoot) {
    let entries;
    try {
        entries = readdirSync(skillsRoot, { withFileTypes: true });
    }
    catch {
        return [];
    }
    const skills = [];
    for (const entry of entries) {
        if (!entry.isDirectory())
            continue;
        const marker = join(skillsRoot, entry.name, SKILL_OWNER_FILE);
        if (!existsSync(marker))
            continue;
        const file = join(skillsRoot, entry.name, 'SKILL.md');
        if (!existsSync(file))
            continue;
        try {
            skills.push({ name: entry.name, text: readFileSync(file, { encoding: 'utf8' }) });
        }
        catch {
            // A skill directory that cannot be read is skipped rather than failing the
            // whole export; the manifest is still useful without it.
        }
    }
    return skills.sort((a, b) => a.name.localeCompare(b.name));
}
/**
 * Builds the inheritance manifest from a store's current state.
 *
 * @param store - Source store.
 * @param options.pluginVersion - Version string recorded in the manifest.
 * @param options.skillsRoot - Directory holding synthesized skills.
 * @param options.gate - Gate identity, e.g. `{name, ref, tasks, result}`.
 * @param options.previous - Manifest this one succeeds, used for `parent` and `generation`.
 * @param options.adoptedFrom - Digest of a manifest whose state was incorporated.
 * @returns The manifest, with `digest` set.
 */
export function buildManifest(store, options = {}) {
    const gate = options.gate ?? {};
    const skills = readOwnedSkills(options.skillsRoot ?? '');
    const memories = [];
    const redacted = [];
    for (const m of store.getActiveMemories(100000)) {
        // A manifest is a file that may travel between machines, so it gets the same
        // credential check extraction applies before writing a memory.
        if (SENSITIVE_RE.test(m.content)) {
            redacted.push(m.content.slice(0, 40));
            continue;
        }
        memories.push({
            kind: m.kind,
            content: m.content,
            importance: m.importance,
            scope: m.scope,
            score: m.score,
            trials: m.trials,
            evidenceFrom: m.evidenceFrom,
            evidenceTo: m.evidenceTo,
        });
    }
    memories.sort((a, b) => a.content.localeCompare(b.content));
    const revisions = store
        .listRevisions({ limit: 100000 })
        .map((r) => ({
        id: r.id,
        title: r.title,
        summary: r.summary,
        motivation: r.motivation,
        evidenceIds: r.evidenceIds,
        gate: r.gate,
        gateRef: r.gateRef,
        gateResult: r.gateResult,
        validationScope: r.validationScope,
        uncertainty: r.uncertainty,
        cost: r.cost,
        effectMetric: r.effectMetric,
        effectBefore: r.effectBefore,
        effectAfter: r.effectAfter,
        status: r.status,
        createdAt: r.createdAt,
    }))
        .sort((a, b) => a.id.localeCompare(b.id));
    const manifest = {
        kind: MANIFEST_KIND,
        version: MANIFEST_VERSION,
        generation: (options.previous?.generation ?? 0) + 1,
        createdAt: Date.now(),
        parent: options.previous?.digest ?? null,
        adoptedFrom: options.adoptedFrom ?? null,
        plugin: { name: 'dsh-self-improved', version: options.pluginVersion ?? '' },
        gate: {
            name: gate.name ?? '',
            ref: gate.ref ?? '',
            tasks: gate.tasks ?? 0,
            result: gate.result ?? '',
        },
        // Derived from what the store actually holds, not from a self-assessment.
        capabilities: {
            provenance: memories.some((m) => m.evidenceFrom > 0 || m.evidenceTo > 0),
            scope: memories.some((m) => m.scope !== ''),
            dedup: store.listRevisions().some((r) => r.title.includes('dedup') || r.title.includes('compaction')),
            revisionLedger: revisions.length > 0,
        },
        revisions,
        memories,
        skills,
        counts: { memories: memories.length, revisions: revisions.length, skills: skills.length, redacted: redacted.length },
    };
    manifest.digest = digestManifest(manifest);
    return manifest;
}
/**
 * Parses manifest text.
 *
 * @throws when the text is not JSON, is not an inheritance manifest, or fails its own
 *   digest check. A tampered manifest is refused rather than partially applied.
 */
export function parseManifest(text) {
    let parsed;
    try {
        parsed = JSON.parse(text);
    }
    catch (error) {
        throw new Error(`清单不是合法 JSON：${error.message}`);
    }
    if (parsed?.kind !== MANIFEST_KIND)
        throw new Error(`不是本插件的继承清单（kind=${parsed?.kind}）`);
    if (parsed.version !== MANIFEST_VERSION)
        throw new Error(`清单版本不支持：${parsed.version}（本插件支持 ${MANIFEST_VERSION}）`);
    const check = verifyManifest(parsed);
    if (!check.ok)
        throw new Error(`清单摘要不符（期望 ${check.expected}，实得 ${check.actual}），拒绝导入`);
    return parsed;
}
/** Reads and parses a manifest, returning `undefined` when the file does not exist. */
export function readManifest(path) {
    if (!existsSync(path))
        return undefined;
    return parseManifest(readFileSync(path, { encoding: 'utf8' }));
}
/** Writes a manifest as pretty JSON, creating the parent directory. */
export function writeManifest(manifest, path) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`, { encoding: 'utf8' });
    return path;
}
/**
 * Computes what adoption would change, without writing anything.
 *
 * Memories are matched with the same similarity and scope rules the extractor uses, so
 * inheriting into an instance that already knows something does not duplicate it.
 *
 * @returns `{ memories, skipped, revisions, skills, conflicts }`.
 */
export function planAdoption(store, manifest, options = {}) {
    const threshold = options.threshold ?? SIMILARITY_THRESHOLD;
    const local = store.getActiveMemories(100000).map((e) => ({
        row: e,
        tokens: tokensOf(e.content),
    }));
    const memories = [];
    const skipped = [];
    for (const m of manifest.memories ?? []) {
        const mTokens = tokensOf(m.content);
        const duplicate = local.find((e) => scopeCovers(e.row.scope ?? '', m.scope ?? '') && similarityOfTokens(e.tokens, mTokens) >= threshold);
        if (duplicate)
            skipped.push({ content: m.content, of: duplicate.row.id, reason: 'duplicate' });
        else
            memories.push(m);
    }
    const localRevisionIds = new Set(store.listRevisions({ limit: 100000 }).map((r) => r.id));
    const revisions = (manifest.revisions ?? []).filter((r) => !localRevisionIds.has(r.id));
    const skillsRoot = options.skillsRoot ?? '';
    const skills = [];
    const conflicts = [];
    for (const s of manifest.skills ?? []) {
        const dir = join(skillsRoot, s.name);
        if (existsSync(join(dir, 'SKILL.md')) && !existsSync(join(dir, SKILL_OWNER_FILE)))
            conflicts.push({ name: s.name, reason: 'local-skill-not-owned-by-plugin' });
        else
            skills.push(s);
    }
    return { memories, skipped, revisions, skills, conflicts };
}
/**
 * Adopts a manifest's state.
 *
 * Dry run unless `apply` is true. Writes only additions: an inherited memory is inserted
 * as a new active memory carrying `inherit:<digest>` as its source session, an inherited
 * revision keeps its original id and status (a reverted revision must arrive reverted, or
 * the successor will re-propose it), and a skill is written only when no unowned local
 * skill occupies that name.
 *
 * @returns The plan plus `applied` and, when applied, the counts actually written.
 */
export function adoptManifest(store, manifest, options = {}) {
    const skillsRoot = options.skillsRoot ?? '';
    const plan = planAdoption(store, manifest, options);
    if (!options.apply)
        return { ...plan, applied: false, written: { memories: 0, revisions: 0, skills: 0 } };
    const source = `${INHERIT_SOURCE_PREFIX}${String(manifest.digest).slice(7, 15)}`;
    const writeDb = () => {
        for (const m of plan.memories) {
            store.insertMemory({
                kind: m.kind,
                content: m.content,
                importance: m.importance,
                scope: m.scope,
                sourceSession: source,
                evidenceFrom: m.evidenceFrom,
                evidenceTo: m.evidenceTo,
            });
        }
        for (const r of plan.revisions) {
            store.insertRevision({
                id: r.id,
                title: r.title,
                summary: r.summary,
                motivation: r.motivation,
                evidenceIds: r.evidenceIds,
                gate: r.gate,
                gateRef: r.gateRef,
                gateResult: r.gateResult,
                validationScope: r.validationScope,
                uncertainty: r.uncertainty,
                cost: r.cost,
                status: r.status,
                effectMetric: r.effectMetric,
                effectBefore: r.effectBefore,
                effectAfter: r.effectAfter,
            });
        }
    };
    if (typeof store.withTransaction === 'function')
        store.withTransaction(writeDb);
    else
        writeDb();
    for (const s of plan.skills) {
        const dir = join(skillsRoot, s.name);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'SKILL.md'), s.text, { encoding: 'utf8' });
        writeFileSync(join(dir, SKILL_OWNER_FILE), `${JSON.stringify({ owner: 'dsh-self-improved', inheritedFrom: manifest.digest, at: Date.now() }, null, 2)}\n`, { encoding: 'utf8' });
    }
    return {
        ...plan,
        applied: true,
        written: { memories: plan.memories.length, revisions: plan.revisions.length, skills: plan.skills.length },
    };
}
/** Default manifest path for a store: `<storageRoot>/inheritance/manifest.json`. */
export function defaultManifestPath(storeDir) {
    return join(storeDir, 'inheritance', 'manifest.json');
}
