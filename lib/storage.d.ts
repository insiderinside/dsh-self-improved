export type MemoryKind = "fact" | "preference" | "event" | "instruction" | "persona";
/** quarantined（L3）：已获证据但反复失败，退出检索与技能合成，等待新证据翻案 */
export type MemoryStatus = "active" | "decayed" | "forgotten" | "corrected" | "quarantined";
export interface MemoryRecord {
    id: string;
    kind: MemoryKind;
    content: string;
    importance: number;
    accessCount: number;
    createdAt: number;
    updatedAt: number;
    status: MemoryStatus;
    supersedes?: string;
    /** 来源会话 id（L3 证据归属）；旧数据为空串 */
    sourceSession: string;
    /** L4：有效性范围（学习发生的工作目录）；空串 = 未限定，不做跨范围降权 */
    scope: string;
    /** L4：产出该记忆的源会话切片起始序号（0 = 无对话出处） */
    evidenceFrom: number;
    /** L4：产出该记忆的源会话切片结束序号 */
    evidenceTo: number;
    /** 结果成功率 0..1（指数滑动平均）；trials=0 时无意义 */
    score: number;
    /** 已观测的结果次数；0 = 尚未验证 */
    trials: number;
}
export interface MemorySearchHit {
    id: string;
    kind: MemoryKind;
    content: string;
    importance: number;
    accessCount: number;
    /** BM25 相关度（越小越相关） */
    score: number;
    /** L3 结果成功率 0..1 */
    evidenceScore: number;
    /** L3 已观测结果次数；0 = 尚未验证 */
    trials: number;
}
/** 单个会话累计的 turn 结果（幂等写入：重复 flush 得到同一计数） */
export interface SessionOutcome {
    completed: number;
    failed: number;
    ok: boolean;
}
export interface MemorySearchOptions {
    limit?: number;
    /** true = 任意词命中（OR，适合召回）；false = 全部词命中（AND，适合精确搜索） */
    matchAny?: boolean;
}
export interface ConversationSliceRecord {
    type: "user" | "assistant" | "tool";
    seq: number;
    turn?: number;
    step?: number;
    ts: number;
    text: string;
    sessionId: string;
    /** assistant 切片发起的工具调用（工具名 + 原始参数 JSON）；纯执行回合的 text 可能为空 */
    toolCalls?: Array<{
        name: string;
        args: string;
    }>;
    /** tool 切片的结构化失败事实（来自 tool/result 事件的 error 字段） */
    error?: {
        name: string;
        code: string;
    };
    /** tool 切片的工具名（由 tool/call 事件按 callId 解析），L4 失败归因用 */
    toolName?: string;
}
export declare class MemoryStore {
    readonly dir: string;
    private db;
    private vectors;
    private closed;
    constructor(dir: string);
    /** 打开一个 SQLite 数据库（node:sqlite，DSH 同款；allowExtension 允许加载 sqlite-vec） */
    private openDatabase;
    private ensureSchema;
    /** 尝试加载 sqlite-vec 扩展；失败仅禁用向量能力（M1 不依赖向量检索） */
    private tryLoadVectors;
    /** 写入一条原子记忆（L1）；L3 起携带 sourceSession 以归属后续结果证据 */
    insertMemory(input: {
        kind: MemoryKind;
        content: string;
        importance?: number;
        supersedes?: string;
        sourceSession?: string;
        /** L4：该记忆的有效性范围（工作目录） */
        scope?: string;
        /** L4：产出该记忆的切片起始序号 */
        evidenceFrom?: number;
        /** L4：产出该记忆的切片结束序号 */
        evidenceTo?: number;
    }): MemoryRecord;
    /** 关键词检索（jieba 分词 + FTS5 + BM25）。matchAny=true 用 OR（召回），默认 AND（精确） */
    searchMemories(query: string, options?: MemorySearchOptions): MemorySearchHit[];
    listMemories(options?: {
        kind?: MemoryKind;
        limit?: number;
        offset?: number;
    }): MemoryRecord[];
    getMemory(id: string): MemoryRecord | undefined;
    /** 标记遗忘（M4 起配合衰减；M1 提供基础删除能力） */
    forgetMemory(id: string): boolean;
    /** 写入/更新记忆向量（向量检索开启时由 recall 调用；vec0 虚拟表不支持 UPSERT，用 INSERT OR REPLACE） */
    upsertEmbedding(memoryId: string, vector: number[]): boolean;
    /** 向量近邻检索（KNN）；返回 [{memoryId, distance}] */
    vectorSearch(vector: number[], limit: number): Array<{
        memoryId: string;
        distance: number;
    }>;
    deleteMemory(id: string): boolean;
    close(): void;
    /** 原始会话切片落盘（L0 JSONL，每行一条；供提取管线输入/备份） */
    appendConversationSlice(sessionId: string, records: ConversationSliceRecord[]): void;
    /** 标记某会话的切片已捕获到 seq（提取队列的待处理水位） */
    markPending(sessionId: string, seq: number, scope?: string): void;
    /** 有待处理切片的会话列表 */
    pendingSessions(): Array<{
        sessionId: string;
        processedSeq: number;
        pendingSeq: number;
        /** L4：该会话的学习范围（工作目录） */
        scope: string;
    }>;
    /** 读取某会话 [fromSeq, toSeq] 区间内的切片（从 JSONL） */
    readSlices(sessionId: string, fromSeq: number, toSeq: number): ConversationSliceRecord[];
    /** 推进已处理水位 */
    advanceProcessed(sessionId: string, seq: number): void;
    /** 最新一条活跃记忆的创建时间（0 = 无）；用于"有新记忆才进化"判断 */
    newestMemoryTs(): number;
    /** 当前活跃记忆（供 consolidate / evolve 使用） */
    getActiveMemories(limit: number, minImportance?: number): MemoryRecord[];
    /** 设置记忆状态（active / corrected / decayed / forgotten / quarantined） */
    setMemoryStatus(id: string, status: MemoryStatus): boolean;
    /**
     * 记录这些记忆被注入使用过（access_count +1）。
     * 衰减评分的 access 因子依赖它；返回受影响行数。
     */
    bumpAccessCount(ids: string[]): number;
    // ---------- L3：结果证据 ----------
    /**
     * 记录会话累计的 turn 结果（参数为累计值，非增量）：
     * 重复 flush 与进程重启后的重放都得到相同结果，不会重复叠加证据。
     * @returns ok 为会话是否算验证通过（多数 turn completed）；changed 表示结论是否翻转；applied 为受影响记忆数
     */
    recordSessionOutcome(sessionId: string, counter: {
        completed: number;
        failed: number;
    }): {
        ok: boolean;
        changed: boolean;
        applied: number;
    };
    /** 会话结果快照（无记录返回 undefined） */
    getSessionOutcome(sessionId: string): SessionOutcome | undefined;
    /**
     * 把结果增量叠加到来源会话的全部记忆，返回受影响的记忆数。
     * @param successes 本次新增的 completed turn 数
     * @param failures 本次新增的 failed turn 数
     */
    applyOutcomeToSource(sessionId: string, successes: number, failures: number): number;
    /** 用已有会话结果给新记忆做证据种子：score = 成功率，trials = 观测到的 turn 数 */
    seedEvidence(id: string, completed: number, failed: number): boolean;
    /** L3 隔离：证据充足但成功率低于 threshold 的活跃记忆标记 quarantined；返回隔离数 */
    quarantineLowScore(threshold: number, minTrials?: number): number;
    /** L3 已验证记忆：只有拿到正面证据的记忆才允许进入技能合成（成功过滤） */
    getVerifiedMemories(limit: number, minImportance?: number, minScore?: number): MemoryRecord[];
    /** 保存画像（版本 +1，写 persona.md 镜像） */
    savePersona(content: string): number;
    /** 读取最新画像（无则 undefined） */
    getPersona(): {
        ver: number;
        content: string;
        createdAt: number;
    } | undefined;
    /** 保存场景块 */
    /**
     * Records a retained change.
     *
     * §3.5.4 requires every retained change to be connectable to the evidence that
     * produced it, its later use, and its effects. `motivation`/`evidenceIds` carry the
     * first, `status` the second, and the `effect*` fields the third.
     *
     * @param input.title - Name of the change; `summary` says what changed.
     * @param input.motivation - The observation or measurement that triggered it.
     * @param input.evidenceIds - Memory ids that produced it, linking the ledger to the
     *   provenance recorded on each memory.
     * @param input.gate - Retention gate name; `gateRef` the reference it was checked
     *   against (for example a frozen task-set hash); `gateResult` its outcome.
     * @param input.validationScope - What the change was actually proven on.
     * @param input.uncertainty - What remains unproven.
     * @param input.cost - What the change cost (tokens, latency, complexity).
     * @returns The stored record, with `status` starting at `retained`.
     */
    insertRevision(input: {
        title: string;
        summary?: string;
        motivation?: string;
        evidenceIds?: string[];
        gate?: string;
        gateRef?: string;
        gateResult?: string;
        validationScope?: string;
        uncertainty?: string;
        cost?: string;
    }): RevisionRecord;
    /**
     * Updates a revision's later use (`status`) or its measured effect.
     *
     * Unknown patch keys are ignored rather than written. Setting either effect bound
     * stamps `effectMeasuredAt`.
     *
     * @returns The updated record, or `undefined` when the id is unknown.
     */
    updateRevision(id: string, patch: {
        status?: RevisionStatus;
        effectMetric?: string;
        effectBefore?: number | null;
        effectAfter?: number | null;
    }): RevisionRecord | undefined;
    /** @returns The record, or `undefined` when the id is unknown. */
    getRevision(id: string): RevisionRecord | undefined;
    /** @param options.status - Restrict to one status; newest first. */
    listRevisions(options?: {
        status?: RevisionStatus;
        limit?: number;
    }): RevisionRecord[];
    private rowToRevision;
    saveScene(input: {
        id: string;
        title: string;
        markdown: string;
        memoryIds: string[];
    }): void;
    listScenes(limit?: number): Array<{
        id: string;
        title: string;
        markdown: string;
        memoryIds: string[];
        updatedAt: number;
    }>;
    /** 删除超过保留期的 forgotten 记忆（清理） */
    deleteForgottenOlderThan(ts: number): number;
    /** 画像版本只保留最近 keep 个；返回删除数 */
    prunePersonaVersions(keep: number): number;
    /**
     * 场景治理：① 来源记忆大多已失效（活跃比例 < activeRatio）的场景删除；
     * ② 场景总数超过 maxScenes 时删除最旧的。返回删除数。
     */
    pruneScenes(maxScenes: number, activeRatio: number): number;
    /** 清理超过保留期的对话切片文件（conversations/*.jsonl）；返回删除文件数 */
    pruneConversationSlices(olderThanMs: number): number;
}
/** Lifecycle of a retained change: still deployed, undone, or replaced by a later one. */
export type RevisionStatus = "retained" | "reverted" | "superseded";
/** One entry in the L4 revision ledger. */
export interface RevisionRecord {
    id: string;
    title: string;
    summary: string;
    /** The observation or measurement that triggered the change. */
    motivation: string;
    /** Memory ids that produced the change. */
    evidenceIds: string[];
    gate: string;
    /** What the gate checked against, e.g. the frozen task-set hash at retention time. */
    gateRef: string;
    gateResult: string;
    validationScope: string;
    uncertainty: string;
    cost: string;
    effectMetric: string;
    effectBefore: number | null;
    effectAfter: number | null;
    effectMeasuredAt: number | null;
    status: RevisionStatus;
    createdAt: number;
    updatedAt: number;
}
export declare function tokenize(text: string): string;
export declare function defaultMemoryDir(): string;
//# sourceMappingURL=storage.d.ts.map

/** 判定两条记忆内容重复的 Jaccard 阈值（提取期与召回期共用同一值） */
export declare const SIMILARITY_THRESHOLD: number;

/** 两条内容的 Jaccard 相似度（基于 jieba 分词后的 token 集合） */
export declare function similarity(a: string, b: string): number;

/** 既有记忆的 scope 是否覆盖目标 scope（'' = 通用，覆盖一切） */
export declare function scopeCovers(memoryScope: string, targetScope: string): boolean;
