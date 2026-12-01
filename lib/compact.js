/**
 * Backlog compaction: retire existing near-duplicate memories by merging them.
 *
 *   /memory compact --dry-run     # show what would merge, call nothing
 *   /memory compact --max 25      # merge up to 25 clusters
 *
 * Why this exists separately from extraction-time dedup (M11/M12): those run when a
 * NEW draft arrives, so they never touch duplicates already in the store. Production
 * measurement found the consequence - 8 of 35 injected slots (23%) went to memories
 * that restated a higher-ranked hit.
 *
 * Why it is not a threshold change on the read side: in the 0.45-0.6 band, 30 of 41
 * measured pairs (73%) had unique detail in the shorter memory. Folding them
 * lexically destroys information. So the only mechanism that may decide here is the
 * same one M12 uses - an LLM told to merge without losing conditions - and the
 * verdict is `merge` or leave alone. Nothing is ever dropped.
 *
 * The active-memory cap is 500 by default, so every retired duplicate is a slot
 * handed back to genuinely new knowledge; that is the payoff, not tidiness.
 *
 * Merging is restricted to one scope. Folding an unscoped (universal) memory into a
 * scoped one would silently change where a lesson applies, which is the failure the
 * paper names in §3.5.4 and not something a cleanup pass may decide.
 */
import { similarityOfTokens, tokensOf } from './storage.js'
import { arbitrateDraft } from './extract.js'

/** Pairs above this are candidates for judgment; they are not proven duplicates. */
export const BACKLOG_CANDIDATE_THRESHOLD = 0.45

/**
 * 决定 15 分钟维护轮对重复积压做什么。
 *
 * 关闭自动合并不等于什么都不做：簇扫描不调用模型（`run({dryRun:true})` 在扫描后立刻返回），
 * 实测约 46 毫秒，所以每一轮都扫描是可承受的——积压规模因此始终可见，
 * "要不要开启自动合并"变成一个可以看着数字做的决定，而不是靠猜。
 *
 * 这里曾经只在"本轮有新提取"时才扫描，于是插件关闭一段时间后遗留的积压永远不被发现。
 * 扫描足够便宜之后，那个优化既没必要也制造了盲区。
 *
 * @param schedule - `evolve.compactSchedule` 配置。
 * @returns `{dryRun, maxMerges}`：是否只扫描、本轮最多合并多少簇。
 */
export function planScheduledCompaction(schedule) {
    const maxMerges = schedule?.maxMergesPerRun ?? 0;
    return { dryRun: maxMerges === 0, maxMerges };
}
export class BacklogCompactor {
    constructor(store, callLlm, settings = {}) {
        this.store = store
        this.callLlm = callLlm
        this.settings = settings
    }

    /**
     * Deterministic: same-scope near-duplicate clusters among active memories.
     *
     * @param threshold - Similarity floor for grouping.
     * @returns Clusters of two or more memories, largest first.
     */
    /**
     * 找出同 scope 内互相近似（超过阈值）的记忆分组。
     *
     * 直接比较同一 scope 内的所有配对，而不是先用 FTS 取候选：FTS 每个活跃记忆一次查询，
     * 实测 543 条记忆要 9.4 秒（占扫描的 98%），而全部 60707 个同 scope 配对只要 46 毫秒，
     * 快 206 倍——并且不再受 FTS 召回限制影响，能发现此前被漏掉的重复。
     *
     * 代价是 O(n²)：n 由活跃记忆上限（默认 500）约束，此规模下约 46 毫秒。
     * 若把上限调到数千，这里会先成为瓶颈。
     *
     * @param threshold - Jaccard 相似度阈值，默认 BACKLOG_CANDIDATE_THRESHOLD。
     * @returns 分组数组，每组是同一 scope 的活跃记忆记录。
     */
    clusters(threshold = BACKLOG_CANDIDATE_THRESHOLD) {
        const rows = this.store.getActiveMemories(100_000)
        // 每个活跃记忆只分词一次：分词是这套相似度里较贵的一步，配对循环里复用。
        const tokensById = new Map(rows.map((r) => [r.id, tokensOf(r.content)]))
        const byScope = new Map()
        for (const r of rows) {
            const s = r.scope ?? ''
            let list = byScope.get(s)
            if (!list) {
                list = []
                byScope.set(s, list)
            }
            list.push(r)
        }
        const parent = new Map(rows.map((r) => [r.id, r.id]))
        const find = (x) => {
            while (parent.get(x) !== x) {
                parent.set(x, parent.get(parent.get(x)))
                x = parent.get(x)
            }
            return x
        }
        for (const groupRows of byScope.values()) {
            if (groupRows.length < 2)
                continue
            for (let i = 0; i < groupRows.length; i++) {
                const ti = tokensById.get(groupRows[i].id)
                for (let j = i + 1; j < groupRows.length; j++) {
                    if (similarityOfTokens(ti, tokensById.get(groupRows[j].id)) <= threshold)
                        continue
                    const ra = find(groupRows[i].id)
                    const rb = find(groupRows[j].id)
                    if (ra !== rb)
                        parent.set(ra, rb)
                }
            }
        }
        const grouped = new Map()
        for (const row of rows) {
            const root = find(row.id)
            const group = grouped.get(root) ?? []
            group.push(row)
            grouped.set(root, group)
        }
        return [...grouped.values()].filter((g) => g.length > 1)
    }

    /**
     * Merge clusters, one arbitration call per extra member.
     *
     * A cluster collapses through the arbiter's verdicts, applied pairwise: the
     * running sentence is the "new memory" and the next member is the "existing
     * memory". That reuses M12's prompt, including its rule that a merge must keep
     * the conditions present on either side.
     *
     * `merge` combines the two. `skip` - "the new memory adds no condition, exception
     * or constraint" - means the member's wording is the more complete one, so the
     * member becomes the representative and the previous representative retires;
     * treating `skip` as "nothing happened" would report a genuine duplicate as a
     * cluster that could not be merged. `keep` leaves both rows alone.
     *
     * @param options.dryRun - List candidate clusters only: no model call, no write.
     *   A preview that quietly spends model calls is not a preview.
     * @param options.maxMerges - Cap on clusters collapsed, bounding model spend.
     * @returns Counts plus the per-cluster outcome for review. `errors` counts
     *   arbiter calls that failed outright, which are never reported as declines.
     */
    async run(options = {}) {
        const { dryRun = false, maxMerges = 25, maxCalls = maxMerges * 4, timeoutMs = 60_000 } = options
        // 自己设超时：批量清理可能连着跑几十次调用，任何一次卡住都会让工具永不返回。
        const signal = options.signal ?? AbortSignal.timeout(timeoutMs)
        const threshold = options.threshold ?? BACKLOG_CANDIDATE_THRESHOLD
        const clusters = this.clusters(threshold)
        const report = { clusters: clusters.length, merged: 0, written: 0, kept: 0, retired: 0, calls: 0, errors: 0, dryRun, details: [] }

        if (dryRun) {
            // Upper bound only: the arbiter may decline every one of these.
            report.retired = clusters.reduce((n, c) => n + c.length - 1, 0)
            report.details = clusters.slice(0, maxMerges * 2).map((c) => ({
                action: 'candidate',
                size: c.length,
                preview: c[0].content.slice(0, 70),
            }))
            return report
        }

        for (const cluster of clusters) {
            if (report.merged >= maxMerges || report.calls >= maxCalls) break
            // Prefer the most-evidenced wording as the starting point, so the survivor
            // is the one the system already trusted rather than an arbitrary row.
            const ordered = [...cluster].sort((a, b) => (b.trials - a.trials) || (b.importance - a.importance) || (a.createdAt - b.createdAt))
            const [survivor, ...others] = ordered
            let current = { kind: survivor.kind, content: survivor.content }
            // The row whose text `current` currently is, or null once a merge produces a
            // sentence that no stored row carries.
            let rep = survivor
            const absorbed = []
            const verdicts = []
            for (const member of others) {
                if (report.calls >= maxCalls) break
                report.calls++
                const verdict = await arbitrateDraft(this.callLlm, current, [{ kind: member.kind, content: member.content }], 'backlog-compact', signal)
                if (verdict.failed) {
                    report.errors++
                    verdicts.push('failed')
                    continue
                }
                verdicts.push(verdict.action)
                if (verdict.action === 'merge') {
                    current = { kind: current.kind, content: verdict.content }
                    rep = null
                    absorbed.push(member)
                }
                else if (verdict.action === 'skip') {
                    // `current` carries nothing the member lacks, so the member is the
                    // wording to keep and whatever row carried `current` retires.
                    if (rep) absorbed.push(rep)
                    rep = member
                    current = { kind: member.kind, content: member.content }
                }
                // `keep`: the two rows describe different things; leave both alone.
            }
            if (absorbed.length === 0) {
                // A cluster whose every call failed is an error, not a decline: reporting it
                // as `kept` would let a broken LLM channel look like a cautious model.
                if (verdicts.length > 0 && verdicts.every((v) => v === 'failed'))
                    report.details.push({ action: 'error', size: cluster.length, preview: survivor.content.slice(0, 70), verdicts })
                else {
                    report.kept++
                    report.details.push({ action: 'kept', size: cluster.length, preview: survivor.content.slice(0, 70), verdicts })
                }
                continue
            }
            try {
                const commitCluster = () => {
                    if (rep) {
                        // The surviving wording is already stored and already active, so a new
                        // row would only recreate it. Retiring the others is the whole change.
                        for (const m of absorbed) this.store.setMemoryStatus(m.id, 'corrected')
                    }
                    else {
                        // Non-destructive: the merged sentence is a new row, and every row it
                        // replaces is marked corrected so the merge stays auditable (§3.5.4).
                        this.store.insertMemory({
                            kind: current.kind,
                            content: current.content,
                            importance: Math.max(survivor.importance, ...absorbed.map((m) => m.importance)),
                            scope: survivor.scope,
                            sourceSession: 'backlog-compact',
                            supersedes: survivor.id,
                        })
                        // The new row replaces every member, including the original survivor.
                        for (const m of [survivor, ...absorbed]) this.store.setMemoryStatus(m.id, 'corrected')
                    }
                }
                if (typeof this.store.withTransaction === 'function')
                    this.store.withTransaction(commitCluster)
                else
                    commitCluster()
                if (!rep)
                    report.written++
                report.merged++
                report.retired += absorbed.length
                report.details.push({ action: rep ? 'adopted' : 'merged', size: cluster.length, content: current.content.slice(0, 70), ids: absorbed.map((m) => m.id), verdicts })
            }
            catch {
                report.errors++
                report.details.push({ action: 'error', size: cluster.length, preview: survivor.content.slice(0, 70), verdicts })
            }
        }
        return report
    }
}
