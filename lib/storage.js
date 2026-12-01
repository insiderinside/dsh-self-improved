/**
 * 存储模块（M1）：SQLite 记忆库。
 *
 * - memory.db：memories 主表 + FTS5 全文索引（可重建派生读模型）
 * - vectors.db：sqlite-vec vec0 向量表（M2/M3 起填充 embedding；M1 仅验证扩展可加载）
 *
 * 设计对齐：docs/design/dsh-memory-plugin-design.md §4.2 / §5.3
 */
import { mkdirSync, writeFileSync, readFileSync, existsSync, copyFileSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { getLoadablePath } from "sqlite-vec";
import { resolveDshHome } from "@deepseek-ai/dsh-home-paths";
import { Jieba } from "@node-rs/jieba";
const require = createRequire(import.meta.url);
export class MemoryStore {
    dir;
    db;
    vectors = null;
    closed = false;
    vectorDimensions;
    stmtCache = new Map();
    vecStmtCache = new Map();
    txDepth = 0;
    constructor(dir, options = {}) {
        this.dir = dir;
        const rawDim = Number(options?.vectorDimensions ?? options?.dimensions ?? 1024);
        this.vectorDimensions = Number.isInteger(rawDim) && rawDim > 0 ? rawDim : 1024;
        mkdirSync(dir, { recursive: true });
        this.db = this.openDatabase(join(dir, "memory.db"));
        this.ensureSchema(this.db);
        this.tryLoadVectors();
    }
    /** 获取或缓存预编译语句（仅用于固定 SQL，避免动态 IN (...) 导致缓存无限增长） */
    stmt(sql) {
        let cached = this.stmtCache.get(sql);
        if (!cached) {
            cached = this.db.prepare(sql);
            this.stmtCache.set(sql, cached);
        }
        return cached;
    }
    vecStmt(sql) {
        let cached = this.vecStmtCache.get(sql);
        if (!cached) {
            cached = this.vectors.prepare(sql);
            this.vecStmtCache.set(sql, cached);
        }
        return cached;
    }
    /** 在事务中执行同步操作；支持嵌套调用（内层使用 SAVEPOINT） */
    withTransaction(fn) {
        const nested = this.txDepth > 0;
        const sp = nested ? `sp_${this.txDepth}` : "";
        if (nested) {
            this.db.exec(`SAVEPOINT ${sp}`);
        }
        else {
            this.db.exec("BEGIN IMMEDIATE");
        }
        this.txDepth++;
        try {
            const result = fn();
            if (nested) {
                this.db.exec(`RELEASE SAVEPOINT ${sp}`);
            }
            else {
                this.db.exec("COMMIT");
            }
            return result;
        }
        catch (error) {
            try {
                if (nested) {
                    this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
                    this.db.exec(`RELEASE SAVEPOINT ${sp}`);
                }
                else {
                    this.db.exec("ROLLBACK");
                }
            }
            catch {
                /* noop */
            }
            throw error;
        }
        finally {
            this.txDepth--;
        }
    }
    /** 打开一个 SQLite 数据库（node:sqlite，DSH 同款；allowExtension 允许加载 sqlite-vec） */
    openDatabase(path) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const db = new DatabaseSync(path, { allowExtension: true });
        db.exec("PRAGMA journal_mode = WAL");
        db.exec("PRAGMA busy_timeout = 5000");
        return db;
    }
    ensureSchema(db) {
        db.exec(`
      CREATE TABLE IF NOT EXISTS memories (
        id           TEXT PRIMARY KEY,
        kind         TEXT NOT NULL,
        content      TEXT NOT NULL,
        importance   INTEGER NOT NULL DEFAULT 5,
        access_count INTEGER NOT NULL DEFAULT 0,
        created_at   INTEGER NOT NULL,
        updated_at   INTEGER NOT NULL,
        status       TEXT NOT NULL DEFAULT 'active',
        supersedes   TEXT,
        -- L3：来源会话（证据归属）+ 已获证据数（成功/失败）。score 由 trials 重算，可丢。
        source_session TEXT NOT NULL DEFAULT '',
        -- L4：有效性范围（学习发生的工作目录）。论文 §3.5.4 的
        -- "applies a sound lesson outside its valid scope" 要求记录出处，跨范围时降权而非删除。
        scope        TEXT NOT NULL DEFAULT '',
        -- L4：证据出处（provenance）。论文 §3.5.4 要求把每条保留的变更连回
        -- "the evidence that produced it, its later use, and its effects"。
        -- 存源会话切片序号区间 [evidence_from, evidence_to]，据此可回到原始对话核对。
        evidence_from INTEGER NOT NULL DEFAULT 0,
        evidence_to   INTEGER NOT NULL DEFAULT 0,
        score        REAL NOT NULL DEFAULT 0,
        trials       INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      -- search_text 为 jieba 分词后的空格分隔词序列（unicode61 不做中文分词）
      CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
        search_text,
        kind UNINDEXED,
        content_rowid UNINDEXED,
        tokenize = 'unicode61'
      );
      CREATE INDEX IF NOT EXISTS idx_memories_kind ON memories(kind);
      CREATE INDEX IF NOT EXISTS idx_memories_status ON memories(status);
      CREATE INDEX IF NOT EXISTS idx_memories_active_imp_upd ON memories(importance DESC, updated_at DESC) WHERE status = 'active';
      CREATE INDEX IF NOT EXISTS idx_memories_active_created ON memories(created_at DESC) WHERE status = 'active';
      CREATE INDEX IF NOT EXISTS idx_memories_status_updated ON memories(status, updated_at DESC);
      -- 提取管线状态：每会话已处理/待处理的 L0 seq 游标（持久化，重启不丢）
      CREATE TABLE IF NOT EXISTS extract_state (
        session_id    TEXT PRIMARY KEY,
        -- -1 = 尚未处理过任何切片。用 0 作"未处理"会与"已处理到 seq 0"撞在一起，
        -- 使只含 seq 0 的会话永远进不了队列，且首批 readSlices(0, …) 会漏掉 seq 0。
        processed_seq INTEGER NOT NULL DEFAULT -1,
        pending_seq   INTEGER NOT NULL DEFAULT 0,
        -- L4：会话的工作目录（有效性范围）。提取可能延后到 15 分钟后或重启之后，
        -- 因此范围必须持久化，而不能只在内存里传递。
        scope         TEXT NOT NULL DEFAULT '',
        updated_at    INTEGER NOT NULL
      ) STRICT;
      -- L3 会话结果记录：turn/end reason 归一化为成功/失败证据（learner state）。
      -- 存累计值而非增量，使重复 flush 与进程重启后的重放都幂等。
      CREATE TABLE IF NOT EXISTS session_outcomes (
        session_id  TEXT PRIMARY KEY,
        completed   INTEGER NOT NULL DEFAULT 0,
        failed      INTEGER NOT NULL DEFAULT 0,
        updated_at  INTEGER NOT NULL
      ) STRICT;
      -- L2 场景块（M4）
      CREATE TABLE IF NOT EXISTS scenes (
        id           TEXT PRIMARY KEY,
        title        TEXT NOT NULL,
        markdown     TEXT NOT NULL,
        memory_ids   TEXT NOT NULL DEFAULT '[]',
        created_at   INTEGER NOT NULL,
        updated_at   INTEGER NOT NULL
      ) STRICT;
      -- L3 用户画像版本（M4，append-only 便于回滚）
      CREATE TABLE IF NOT EXISTS persona_versions (
        ver        INTEGER PRIMARY KEY AUTOINCREMENT,
        content    TEXT NOT NULL,
        created_at INTEGER NOT NULL
      ) STRICT;
      -- L4 修订台账（M17）：论文 §3.5.4 要求每个被保留的变更都能连回
      -- (a) 产出它的证据、(b) 后来的使用、(c) 它造成的效果。
      -- 此前这三件事只存在于 README 散文与一次性测量里，系统本身无法回答
      -- "这条行为是哪个修订带来的，它到底有没有用"。
      CREATE TABLE IF NOT EXISTS revisions (
        id               TEXT PRIMARY KEY,
        title            TEXT NOT NULL,
        summary          TEXT NOT NULL DEFAULT '',
        -- (a) 产出它的证据
        motivation       TEXT NOT NULL DEFAULT '',
        evidence_ids     TEXT NOT NULL DEFAULT '[]',
        -- §3.5.3 保留门槛：冻结回归集在保留当时的结果
        gate             TEXT NOT NULL DEFAULT '',
        gate_ref         TEXT NOT NULL DEFAULT '',
        gate_result      TEXT NOT NULL DEFAULT '',
        -- 评估的边界：验证了什么、什么仍未证实、代价是什么
        validation_scope TEXT NOT NULL DEFAULT '',
        uncertainty      TEXT NOT NULL DEFAULT '',
        cost             TEXT NOT NULL DEFAULT '',
        -- (c) 效果：一条可测量的指标，前后取值
        effect_metric    TEXT NOT NULL DEFAULT '',
        effect_before    REAL,
        effect_after     REAL,
        effect_measured_at INTEGER,
        -- (b) 后来的使用：retained / reverted / superseded
        status           TEXT NOT NULL DEFAULT 'retained',
        -- Harness² 采纳（v0.1.3）：一条 lesson 必须点名它关心哪个可编辑组件，并用 verdict
        -- 说明证据到底支持什么（helped/hurt/no observed effect/confounded）。
        -- 旧行留空 = "未声明"，不假装有结论；新列一律走 ensureColumns 增量补齐。
        component        TEXT NOT NULL DEFAULT '',
        verdict          TEXT NOT NULL DEFAULT '',
        cue              TEXT NOT NULL DEFAULT '',
        lesson           TEXT NOT NULL DEFAULT '',
        confidence       TEXT NOT NULL DEFAULT '',
        created_at       INTEGER NOT NULL,
        updated_at       INTEGER NOT NULL
      ) STRICT;
      -- M20 自我课程：这三张表在旧库里已经存在（历史遗留数据），此处保证任何新库也能建出来。
      -- 列定义与线上表逐字一致，新列一律走 ensureColumns 增量补齐。
      CREATE TABLE IF NOT EXISTS curriculum_tasks (
        id                 TEXT PRIMARY KEY,
        title              TEXT NOT NULL,
        goal               TEXT NOT NULL,
        difficulty         INTEGER NOT NULL DEFAULT 5,
        rationale          TEXT NOT NULL DEFAULT '',
        status             TEXT NOT NULL DEFAULT 'proposed',
        novelty            REAL NOT NULL DEFAULT 1,
        score              REAL NOT NULL DEFAULT 0,
        source             TEXT NOT NULL DEFAULT 'auto',
        created_at         INTEGER NOT NULL,
        updated_at         INTEGER NOT NULL,
        solved_at          INTEGER,
        distilled_at       INTEGER
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_tasks_status ON curriculum_tasks(status);
      CREATE TABLE IF NOT EXISTS scaffolds (
        task_id          TEXT PRIMARY KEY,
        steps            TEXT NOT NULL,
        tools            TEXT NOT NULL DEFAULT '[]',
        verification     TEXT NOT NULL DEFAULT '',
        success_criteria TEXT NOT NULL DEFAULT '[]',
        generated_at     INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS rollouts (
        id          TEXT PRIMARY KEY,
        task_id     TEXT NOT NULL,
        kind        TEXT NOT NULL DEFAULT 'manual',
        success     INTEGER NOT NULL DEFAULT 0,
        output      TEXT NOT NULL DEFAULT '',
        duration_ms INTEGER NOT NULL DEFAULT 0,
        created_at  INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_rollouts_task ON rollouts(task_id);
    `);
        this.ensureColumns(db);
        // L3：证据按来源会话归属，每次 flush 都按 source_session 更新，必须走索引。
        // 必须放在 ensureColumns 之后——旧库的 source_session 列此刻才补齐。
        db.exec("CREATE INDEX IF NOT EXISTS idx_memories_source_session ON memories(source_session)");
        // L4：按 scope 过滤候选池，避免把别的项目的经验当通用规则
        db.exec("CREATE INDEX IF NOT EXISTS idx_memories_scope ON memories(scope)");
    }
    /**
     * 增量迁移：老库（无 L3/L4 列）补列。SQLite 的 CREATE TABLE IF NOT EXISTS 不会给已存在的表加列，
     * 必须显式 ALTER；重复执行安全（列已存在则跳过）。
     */
    ensureColumns(db) {
        const existing = new Set(db.prepare("PRAGMA table_info(memories)").all().map((r) => String(r.name)));
        const additions = [
            ["source_session", "TEXT NOT NULL DEFAULT ''"],
            ["scope", "TEXT NOT NULL DEFAULT ''"],
            ["evidence_from", "INTEGER NOT NULL DEFAULT 0"],
            ["evidence_to", "INTEGER NOT NULL DEFAULT 0"],
            ["score", "REAL NOT NULL DEFAULT 0"],
            ["trials", "INTEGER NOT NULL DEFAULT 0"],
        ];
        for (const [name, decl] of additions) {
            if (existing.has(name))
                continue;
            db.exec(`ALTER TABLE memories ADD COLUMN ${name} ${decl}`);
        }
        // M20 课程任务：旧库的 curriculum_tasks 没有这三列，且它们都是 M20 才需要的信息。
        // requires_approval 决定一条任务能否自动执行：默认 1（保守）——拿不准就不要自动跑。
        const taskCols = new Set(db.prepare("PRAGMA table_info(curriculum_tasks)").all().map((r) => String(r.name)));
        for (const [name, decl] of [
            ["requires_approval", "INTEGER NOT NULL DEFAULT 1"],
            ["scope", "TEXT NOT NULL DEFAULT ''"],
            ["distilled_revision", "TEXT NOT NULL DEFAULT ''"],
        ]) {
            if (!taskCols.has(name))
                db.exec(`ALTER TABLE curriculum_tasks ADD COLUMN ${name} ${decl}`);
        }
        // extract_state 是独立的旧表，同样需要补 scope 列（L4 范围持久化）
        const stateCols = new Set(db.prepare("PRAGMA table_info(extract_state)").all().map((r) => String(r.name)));
        if (!stateCols.has("scope"))
            db.exec("ALTER TABLE extract_state ADD COLUMN scope TEXT NOT NULL DEFAULT ''");
        // Harness² 采纳（v0.1.3）：线上 revisions 表建立于这五列之前，不加这一轮迁移，
        // 已存在的台账会在读 component/verdict 时得到 undefined，而不是"未声明"。
        // 默认空串而非 NULL：空串在 SQLite 里可比较、可排序，且能和"明确写了 confounded"区分开。
        const revCols = new Set(db.prepare("PRAGMA table_info(revisions)").all().map((r) => String(r.name)));
        for (const [name, decl] of [
            ["component", "TEXT NOT NULL DEFAULT ''"],
            ["verdict", "TEXT NOT NULL DEFAULT ''"],
            ["cue", "TEXT NOT NULL DEFAULT ''"],
            ["lesson", "TEXT NOT NULL DEFAULT ''"],
            ["confidence", "TEXT NOT NULL DEFAULT ''"],
        ]) {
            if (!revCols.has(name))
                db.exec(`ALTER TABLE revisions ADD COLUMN ${name} ${decl}`);
        }
    }
    /** 尝试加载 sqlite-vec 扩展；失败仅禁用向量能力（M1 不依赖向量检索） */
    tryLoadVectors() {
        try {
            this.vectors = this.openDatabase(join(this.dir, "vectors.db"));
            this.vectors.loadExtension(getLoadablePath());
            const existing = this.vectors
                .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'memory_vec'")
                .get();
            if (existing && typeof existing.sql === "string") {
                const m = /FLOAT\[(\d+)\]/i.exec(existing.sql);
                const existingDim = m ? Number(m[1]) : null;
                if (existingDim && existingDim !== this.vectorDimensions) {
                    console.warn(`[dsh-self-improved] memory_vec 维度不匹配（库中=${existingDim}，配置=${this.vectorDimensions}），向量检索禁用`);
                    try {
                        this.vectors.close();
                    }
                    catch { /* noop */ }
                    this.vectors = null;
                    return;
                }
            }
            else {
                this.vectors.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS memory_vec USING vec0(
          memory_id TEXT PRIMARY KEY,
          embedding FLOAT[${this.vectorDimensions}]
        );
      `);
            }
        }
        catch (error) {
            console.warn("[dsh-self-improved] sqlite-vec 不可用，向量检索禁用：", String(error));
            this.vectors = null;
        }
    }
    /** 写入一条原子记忆（L1）；L3 起携带 source_session 以归属后续证据，L4 起携带 scope 限定有效范围 */
    insertMemory(input) {
        const now = Date.now();
        const record = {
            id: randomUUID(),
            kind: input.kind,
            content: input.content,
            importance: Math.max(1, Math.min(10, input.importance ?? 5)),
            accessCount: 0,
            createdAt: now,
            updatedAt: now,
            status: "active",
            supersedes: input.supersedes,
            sourceSession: input.sourceSession ?? "",
            scope: input.scope ?? "",
            evidenceFrom: input.evidenceFrom ?? 0,
            evidenceTo: input.evidenceTo ?? 0,
            score: 0,
            trials: 0,
        };
        this.withTransaction(() => {
            this.stmt(`INSERT INTO memories (id, kind, content, importance, access_count, created_at, updated_at, status, supersedes, source_session, scope, evidence_from, evidence_to, score, trials)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
                .run(record.id, record.kind, record.content, record.importance, 0, now, now, "active", record.supersedes ?? null, record.sourceSession, record.scope, record.evidenceFrom, record.evidenceTo, 0, 0);
            this.stmt(`INSERT INTO memories_fts (search_text, kind, content_rowid) VALUES (?, ?, ?)`)
                .run(tokenize(record.content), record.kind, record.id);
            // L3：若来源会话已有结果，新记忆直接继承该会话的观测结果
            // （用成功率与 turn 数做种子，而不是会话级的"多数通过"，后者会高估）
            const outcome = this.getSessionOutcome(record.sourceSession);
            if (outcome)
                this.seedEvidence(record.id, outcome.completed, outcome.failed);
        });
        return record;
    }
    /**
     * 用已有会话结果给新记忆做证据种子：score = 成功率，trials = 观测到的 turn 数。
     * 与逐次 markEvidence 的累加结果等价，但一次写入完成。
     */
    seedEvidence(id, completed, failed) {
        const trials = completed + failed;
        if (trials <= 0)
            return false;
        const res = this
            .stmt("UPDATE memories SET score = ?, trials = ?, updated_at = ? WHERE id = ?")
            .run(completed / trials, trials, Date.now(), id);
        return res.changes > 0;
    }
    // ---------- L3：结果证据（learner state → experience acquisition） ----------
    /**
     * 记录会话结果。参数是本会话累计的 turn 统计（非增量），因此重复 flush 与进程重启后的
     * 事件重放都得到相同结果——不会把证据重复叠加到记忆上。
     *
     * 已有记忆的来源会话出现新结果时，证据增量会叠加到这些记忆上（学习者状态驱动经验更新）。
     */
    recordSessionOutcome(sessionId, counter) {
        return this.withTransaction(() => {
            const prev = this.stmt("SELECT completed, failed FROM session_outcomes WHERE session_id = ?").get(sessionId);
            const prevOk = outcomeOk(prev ? Number(prev.completed) : 0, prev ? Number(prev.failed) : 0);
            const ok = outcomeOk(counter.completed, counter.failed);
            const delta = prev
                ? { completed: counter.completed - Number(prev.completed), failed: counter.failed - Number(prev.failed) }
                : { completed: counter.completed, failed: counter.failed };
            this
                .stmt(`INSERT INTO session_outcomes (session_id, completed, failed, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           completed = excluded.completed, failed = excluded.failed, updated_at = excluded.updated_at`)
                .run(sessionId, counter.completed, counter.failed, Date.now());
            // 只有结果变化时才追加证据，且只追加"本次新出现的 turn"。
            // 一次 UPDATE 完成整批叠加（successes 个成功 + newFails 个失败），
            // 避免按 turn 循环：score 是加权平均，批量与逐次的数学结果相同。
            let applied = 0;
            if (delta.completed > 0 || delta.failed > 0)
                applied = this.applyOutcomeToSource(sessionId, delta.completed, delta.failed);
            return { ok, changed: prevOk !== ok, applied };
        });
    }
    /** 会话结果快照（无记录返回 undefined） */
    getSessionOutcome(sessionId) {
        if (!sessionId)
            return undefined;
        const row = this.stmt("SELECT completed, failed FROM session_outcomes WHERE session_id = ?").get(sessionId);
        if (!row)
            return undefined;
        const completed = Number(row.completed);
        const failed = Number(row.failed);
        return { completed, failed, ok: outcomeOk(completed, failed) };
    }
    /**
     * 把结果增量叠加到来源于该会话的全部记忆，返回受影响的记忆数。
     *
     * score 用加权平均一次算完：`(score*trials + successes) / (trials + successes + failures)`，
     * 等价于逐次 markEvidence 的结果（乘法与加法可结合），因此可以用单条 UPDATE 处理整批 turn。
     */
    applyOutcomeToSource(sessionId, successes, failures) {
        const res = this
            .stmt(`UPDATE memories
         SET score = (score * trials + ?) / (trials + ? + ?),
             trials = trials + ? + ?,
             updated_at = ?
         WHERE source_session = ?`)
            .run(successes, successes, failures, successes, failures, Date.now(), sessionId);
        return Number(res.changes);
    }
    /**
     * L3 隔离：已获证据（trials >= minTrials）但成功率低于 threshold 的记忆标记 quarantined。
     * recall 只读 active，因此被隔离的记忆自动退出注入与技能合成。
     */
    quarantineLowScore(threshold, minTrials = 2) {
        const res = this
            .stmt(`UPDATE memories SET status = 'quarantined', updated_at = ?
         WHERE status = 'active' AND trials >= ? AND score < ?`)
            .run(Date.now(), minTrials, threshold);
        return Number(res.changes);
    }
    /** L3 已验证记忆：只有拿到正面证据的记忆才允许进入技能合成（成功过滤） */
    getVerifiedMemories(limit, minImportance = 0, minScore = 0.5) {
        const rows = this
            .stmt(`SELECT * FROM memories
         WHERE status = 'active' AND trials > 0 AND score >= ?
           AND importance >= ?
         ORDER BY score DESC, importance DESC LIMIT ?`)
            .all(minScore, minImportance, limit);
        return rows.map((r) => this.rowToRecord(r));
    }
    /** 统一行 → MemoryRecord 映射（新增 L3/L4 字段的唯一出处） */
    rowToRecord(r) {
        return {
            id: String(r.id),
            kind: r.kind,
            content: String(r.content),
            importance: Number(r.importance),
            accessCount: Number(r.access_count),
            createdAt: Number(r.created_at),
            updatedAt: Number(r.updated_at),
            status: r.status,
            supersedes: r.supersedes == null ? undefined : String(r.supersedes),
            sourceSession: r.source_session == null ? "" : String(r.source_session),
            scope: r.scope == null ? "" : String(r.scope),
            evidenceFrom: Number(r.evidence_from ?? 0),
            evidenceTo: Number(r.evidence_to ?? 0),
            score: Number(r.score ?? 0),
            trials: Number(r.trials ?? 0),
        };
    }
    /** 关键词检索（jieba 分词 + FTS5 + BM25）。matchAny=true 用 OR（召回），默认 AND（精确） */
    searchMemories(query, options = {}) {
        const limit = options.limit ?? 10;
        if (!query.trim())
            return [];
        const terms = tokenize(query)
            .split(/\s+/)
            .filter(Boolean)
            .map((term) => `"${term}"`);
        if (terms.length === 0)
            return [];
        const escaped = terms.join(options.matchAny ? " OR " : " AND ");
        const stmt = this.stmt(`
      SELECT m.id, m.kind, m.content, m.importance, m.access_count, m.score, m.trials, m.scope,
             bm25(memories_fts) AS score_bm25
      FROM memories_fts
      JOIN memories m ON m.id = memories_fts.content_rowid
      WHERE memories_fts MATCH ?
        AND m.status = 'active'
      ORDER BY score_bm25
      LIMIT ?
    `);
        const rows = stmt.all(escaped, limit);
        return rows.map((row) => ({
            id: String(row.id),
            kind: row.kind,
            content: String(row.content),
            importance: Number(row.importance),
            accessCount: Number(row.access_count),
            score: Number(row.score_bm25),
            evidenceScore: Number(row.score ?? 0),
            trials: Number(row.trials ?? 0),
            scope: row.scope == null ? "" : String(row.scope),
        }));
    }
    listMemories(options = {}) {
        const limit = options.limit ?? 50;
        const offset = options.offset ?? 0;
        let query = "SELECT * FROM memories";
        const conditions = [];
        const params = [];
        if (options.status) {
            conditions.push("status = ?");
            params.push(options.status);
        }
        if (options.kind) {
            conditions.push("kind = ?");
            params.push(options.kind);
        }
        if (conditions.length > 0) {
            query += " WHERE " + conditions.join(" AND ");
        }
        query += " ORDER BY updated_at DESC LIMIT ? OFFSET ?";
        params.push(limit, offset);
        const rows = this.db.prepare(query).all(...params);
        return rows.map((r) => this.rowToRecord(r));
    }
    getMemory(id) {
        const row = this.stmt("SELECT * FROM memories WHERE id = ?").get(id);
        if (!row)
            return undefined;
        return this.rowToRecord(row);
    }
    /** 批量按 id 查询记忆，消除 vectorSearch 等路径的 N+1 查询 */
    getMemoriesByIds(ids) {
        const unique = [...new Set(ids)].filter(Boolean);
        if (unique.length === 0)
            return [];
        const out = [];
        const CHUNK = 500;
        for (let i = 0; i < unique.length; i += CHUNK) {
            const chunk = unique.slice(i, i + CHUNK);
            const marks = chunk.map(() => "?").join(",");
            const rows = this.db.prepare(`SELECT * FROM memories WHERE id IN (${marks})`).all(...chunk);
            for (const r of rows)
                out.push(this.rowToRecord(r));
        }
        return out;
    }
    /** 标记遗忘（M4 起配合衰减；M1 提供基础删除能力） */
    forgetMemory(id) {
        const res = this.stmt("UPDATE memories SET status = 'forgotten', updated_at = ? WHERE id = ?").run(Date.now(), id);
        return res.changes > 0;
    }
    // ---------- 向量（M3，sqlite-vec KNN） ----------
    /** 写入/更新记忆向量（向量检索开启时由 recall 调用；vec0 虚拟表不支持 UPSERT，用 INSERT OR REPLACE） */
    upsertEmbedding(memoryId, vector) {
        if (!this.vectors)
            return false;
        try {
            this
                .vecStmt("INSERT OR REPLACE INTO memory_vec (memory_id, embedding) VALUES (?, ?)")
                .run(memoryId, JSON.stringify(vector));
            return true;
        }
        catch (error) {
            console.warn("[dsh-self-improved] upsertEmbedding failed:", String(error));
            return false;
        }
    }
    /** 向量近邻检索（KNN）；返回 [{memoryId, distance}] */
    vectorSearch(vector, limit) {
        if (!this.vectors || vector.length === 0)
            return [];
        try {
            const rows = this
                .vecStmt("SELECT memory_id, distance FROM memory_vec WHERE embedding MATCH ? ORDER BY distance LIMIT ?")
                .all(JSON.stringify(vector), limit);
            return rows.map((r) => ({ memoryId: String(r.memory_id), distance: Number(r.distance) }));
        }
        catch (error) {
            console.warn("[dsh-self-improved] vectorSearch failed:", String(error));
            return [];
        }
    }
    deleteMemory(id) {
        return this.withTransaction(() => {
            const res = this.stmt("DELETE FROM memories WHERE id = ?").run(id);
            this.stmt("DELETE FROM memories_fts WHERE content_rowid = ?").run(id);
            return res.changes > 0;
        });
    }
    close() {
        if (this.closed)
            return;
        this.closed = true;
        this.vecStmtCache.clear();
        this.stmtCache.clear();
        try {
            this.vectors?.close();
        }
        catch { /* noop */ }
        this.db.close();
    }
    /** 原始会话切片落盘（L0 JSONL，每行一条；供提取管线输入/备份） */
    appendConversationSlice(sessionId, records) {
        if (records.length === 0)
            return;
        const dir = join(this.dir, "conversations");
        mkdirSync(dir, { recursive: true });
        const path = join(dir, `${safeSegment(sessionId)}.jsonl`);
        const lines = records.map((r) => JSON.stringify(r)).join("\n") + "\n";
        writeFileSync(path, lines, { encoding: "utf8", flag: "a" });
    }
    // ---------- 提取管线状态（M2） ----------
    /** 标记某会话的切片已捕获到 seq（提取队列的待处理水位）；scope 为该会话的工作目录 */
    markPending(sessionId, seq, scope) {
        this
            .stmt(`INSERT INTO extract_state (session_id, processed_seq, pending_seq, scope, updated_at)
         VALUES (?, -1, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           pending_seq = MAX(pending_seq, excluded.pending_seq),
           scope = CASE WHEN excluded.scope <> '' THEN excluded.scope ELSE scope END,
           updated_at = excluded.updated_at`)
            .run(sessionId, seq, scope ?? "", Date.now());
    }
    /** 有待处理切片的会话列表（含 L4 学习范围） */
    pendingSessions() {
        const rows = this
            .stmt("SELECT session_id, processed_seq, pending_seq, scope FROM extract_state WHERE pending_seq > processed_seq")
            .all();
        return rows.map((r) => ({
            sessionId: String(r.session_id),
            processedSeq: Number(r.processed_seq),
            pendingSeq: Number(r.pending_seq),
            scope: r.scope == null ? "" : String(r.scope),
        }));
    }
    /** 读取某会话 [fromSeq, toSeq] 区间内的切片（从 JSONL） */
    readSlices(sessionId, fromSeq, toSeq) {
        if (toSeq <= fromSeq)
            return [];
        const path = join(this.dir, "conversations", `${safeSegment(sessionId)}.jsonl`);
        let raw;
        try {
            raw = readFileSync(path, "utf8");
        }
        catch {
            return [];
        }
        const out = [];
        const seqRe = /"seq"\s*:\s*(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;
        let pos = 0;
        while (pos <= raw.length) {
            const nl = raw.indexOf("\n", pos);
            const line = nl === -1 ? raw.slice(pos) : raw.slice(pos, nl);
            pos = nl === -1 ? raw.length + 1 : nl + 1;
            if (!line.trim())
                continue;
            // 先用轻量正则预筛 seq，跳过区间外的行以避免无谓的 JSON.parse
            if (!line.includes("\\u")) {
                seqRe.lastIndex = 0;
                let inRange = false;
                let match;
                while ((match = seqRe.exec(line)) !== null) {
                    const n = Number(match[1]);
                    if (n > fromSeq && n <= toSeq) {
                        inRange = true;
                        break;
                    }
                }
                if (!inRange)
                    continue;
            }
            try {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                const rec = JSON.parse(line);
                if (typeof rec.seq === "number" && rec.seq > fromSeq && rec.seq <= toSeq)
                    out.push(rec);
            }
            catch {
                // 忽略坏行
            }
        }
        return out;
    }
    /** 推进已处理水位 */
    advanceProcessed(sessionId, seq) {
        this
            .stmt("UPDATE extract_state SET processed_seq = ?, updated_at = ? WHERE session_id = ?")
            .run(seq, Date.now(), sessionId);
    }
    // ---------- M4：场景 / 画像 / 衰减 ----------
    /** 最新一条活跃记忆的创建时间（0 = 无）；用于"有新记忆才进化"判断 */
    newestMemoryTs() {
        const row = this.stmt("SELECT MAX(created_at) m FROM memories WHERE status = 'active'").get();
        return row && row.m !== null ? row.m : 0;
    }
    /** 当前活跃记忆（供 consolidate / evolve 使用） */
    getActiveMemories(limit, minImportance = 0) {
        const rows = minImportance > 0
            ? this.stmt("SELECT * FROM memories WHERE status = 'active' AND importance >= ? ORDER BY importance DESC, updated_at DESC LIMIT ?").all(minImportance, limit)
            : this.stmt("SELECT * FROM memories WHERE status = 'active' ORDER BY importance DESC, updated_at DESC LIMIT ?").all(limit);
        return rows.map((r) => this.rowToRecord(r));
    }
    /** 设置记忆状态（corrected / decayed / forgotten / active） */
    setMemoryStatus(id, status) {
        const res = this.stmt("UPDATE memories SET status = ?, updated_at = ? WHERE id = ?").run(status, Date.now(), id);
        return res.changes > 0;
    }
    /**
     * 记录"这条记忆被注入使用过"。衰减评分里的 access 因子依赖它，
     * 而在此之前没有任何代码路径写入 access_count（线上 10131 条全为 0），
     * 使"越常用越重要"这一项恒等于 1，即失效。
     *
     * 批量累加，由 recall 在返回命中时调用。
     */
    bumpAccessCount(ids) {
        const unique = [...new Set(ids)].filter(Boolean);
        if (unique.length === 0)
            return 0;
        const marks = unique.map(() => "?").join(",");
        const res = this.db
            .prepare(`UPDATE memories SET access_count = access_count + 1 WHERE id IN (${marks})`)
            .run(...unique);
        return Number(res.changes);
    }
    /** 保存画像（版本 +1，写 persona.md 镜像） */
    savePersona(content) {
        const now = Date.now();
        const res = this.db.prepare("INSERT INTO persona_versions (content, created_at) VALUES (?, ?)").run(content, now);
        const ver = Number(res.lastInsertRowid);
        const dir = join(this.dir, "persona");
        mkdirSync(dir, { recursive: true });
        // 滚动备份：保留 persona.md.bak1 / .bak2
        const main = join(dir, "persona.md");
        if (existsSyncSafe(main)) {
            const bak2 = join(dir, "persona.md.bak2");
            const bak1 = join(dir, "persona.md.bak1");
            if (existsSyncSafe(bak1))
                copyFileSyncSafe(bak1, bak2);
            copyFileSyncSafe(main, bak1);
        }
        writeFileSync(main, content, { encoding: "utf8" });
        return ver;
    }
    /** 读取最新画像（无则 undefined） */
    getPersona() {
        const row = this.stmt("SELECT ver, content, created_at FROM persona_versions ORDER BY ver DESC LIMIT 1").get();
        if (!row)
            return undefined;
        return { ver: Number(row.ver), content: String(row.content), createdAt: Number(row.created_at) };
    }
    /** 保存场景块 */
    saveScene(input) {
        const now = Date.now();
        this
            .stmt(`INSERT INTO scenes (id, title, markdown, memory_ids, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET title = excluded.title, markdown = excluded.markdown, memory_ids = excluded.memory_ids, updated_at = excluded.updated_at`)
            .run(input.id, input.title, input.markdown, JSON.stringify(input.memoryIds), now, now);
    }
    listScenes(limit = 20) {
        const rows = this.stmt("SELECT * FROM scenes ORDER BY updated_at DESC LIMIT ?").all(limit);
        return rows.map((r) => ({
            id: String(r.id),
            title: String(r.title),
            markdown: String(r.markdown),
            memoryIds: JSON.parse(String(r.memory_ids)),
            updatedAt: Number(r.updated_at),
        }));
    }
    // ---------- L4 修订台账（M17） ----------
    /**
     * 记录一条被保留的变更。
     * @param input.title - 变更的名字；@param input.summary - 改了什么。
     * @param input.motivation - 触发它的观察或测量（证据的散文部分）。
     * @param input.evidenceIds - 产出它的记忆 id，使台账能连回原始证据。
     * @param input.gate/gateRef/gateResult - 保留当时的门槛与结果（§3.5.3）。
     * @returns 新记录。
     */
    insertRevision(input) {
        const now = Date.now();
        // id/status/efek boleh ditentukan pemanggil hanya oleh jalur impor warisan (L5),
        // yang harus mempertahankan identitas dan status asli: revisi yang sudah di-rollback
        // wajib tiba dalam keadaan rolled back, kalau tidak penerus akan mengusulkannya lagi.
        const record = {
            id: input.id ?? randomUUID(),
            title: String(input.title ?? '').trim(),
            summary: String(input.summary ?? ''),
            motivation: String(input.motivation ?? ''),
            evidenceIds: Array.isArray(input.evidenceIds) ? input.evidenceIds.map(String) : [],
            gate: String(input.gate ?? ''),
            gateRef: String(input.gateRef ?? ''),
            gateResult: String(input.gateResult ?? ''),
            validationScope: String(input.validationScope ?? ''),
            uncertainty: String(input.uncertainty ?? ''),
            cost: String(input.cost ?? ''),
            effectMetric: String(input.effectMetric ?? ''),
            effectBefore: input.effectBefore ?? null,
            effectAfter: input.effectAfter ?? null,
            effectMeasuredAt: input.effectBefore == null && input.effectAfter == null ? null : now,
            status: input.status ?? 'retained',
            // Harness²：这条变更动的是哪个可编辑组件，证据支持什么结论，以及它能否迁移。
            // 全部按原样存字符串，不在这里做校验——校验属于 validateClaims，
            // 存储层只负责"说过的就存下来"，否则写错的 claim 会被静默改写成语义不同的 claim。
            component: String(input.component ?? ''),
            verdict: String(input.verdict ?? ''),
            cue: String(input.cue ?? ''),
            lesson: String(input.lesson ?? ''),
            confidence: String(input.confidence ?? ''),
            createdAt: now,
            updatedAt: now,
        };
        this.db
            .prepare(`INSERT INTO revisions (id, title, summary, motivation, evidence_ids, gate, gate_ref, gate_result,
          validation_scope, uncertainty, cost, effect_metric, effect_before, effect_after, effect_measured_at,
          status, component, verdict, cue, lesson, confidence, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(record.id, record.title, record.summary, record.motivation, JSON.stringify(record.evidenceIds), record.gate, record.gateRef, record.gateResult, record.validationScope, record.uncertainty, record.cost, record.effectMetric, record.effectBefore, record.effectAfter, record.effectMeasuredAt, record.status, record.component, record.verdict, record.cue, record.lesson, record.confidence, now, now);
        return record;
    }
    /**
     * 更新一条修订：效果测量（(c) 效果）或状态迁移（(b) 后来的使用）。
     * 只接受已知字段，未知键被忽略而不是写进数据库。
     * @returns 更新后的记录；id 不存在时返回 undefined。
     */
    updateRevision(id, patch = {}) {
        const columns = {
            status: 'status',
            effectMetric: 'effect_metric',
            effectBefore: 'effect_before',
            effectAfter: 'effect_after',
            // 这两条只有事后才会变准：M17 要求修订写清"验证到了什么"和"仍未证实什么"，
            // 而证据是后来才落地的。
            validationScope: 'validation_scope',
            uncertainty: 'uncertainty',
            // Harness²：一条编辑的结论可以也应该被后来的证据改写——把 confounded 收窄成
            // helped/hurt，或把 high 降成 low，都发生在这条变更跑完之后。cue/lesson 同样
            // 允许收紧措辞，因为"能触发且能执行"的判据只有事后才看得清。
            component: 'component',
            verdict: 'verdict',
            cue: 'cue',
            lesson: 'lesson',
            confidence: 'confidence',
        };
        // 未知字段一律抛错。静默丢掉的后果不是少改一个字段，而是调用方以为更正生效了、
        // 账本里却留着旧说法——一份会悄悄对你说"我说的是那个意思"的账本没有价值。
        const unknown = Object.keys(patch).filter((key) => !(key in columns));
        if (unknown.length > 0)
            throw new Error(`updateRevision: 不支持的字段 ${unknown.join(', ')}（可用：${Object.keys(columns).join(', ')}）`);
        const sets = [];
        const values = [];
        for (const [key, column] of Object.entries(columns)) {
            if (patch[key] === undefined)
                continue;
            sets.push(`${column} = ?`);
            values.push(patch[key]);
        }
        if (sets.length === 0)
            return this.getRevision(id);
        if (patch.effectBefore !== undefined || patch.effectAfter !== undefined) {
            sets.push('effect_measured_at = ?');
            values.push(Date.now());
        }
        sets.push('updated_at = ?');
        values.push(Date.now(), id);
        const res = this.db.prepare(`UPDATE revisions SET ${sets.join(', ')} WHERE id = ?`).run(...values);
        return res.changes > 0 ? this.getRevision(id) : undefined;
    }
    getRevision(id) {
        const row = this.stmt("SELECT * FROM revisions WHERE id = ?").get(id);
        return row ? this.rowToRevision(row) : undefined;
    }
    /** @param options.status - 只看某个状态（retained/reverted/superseded）。 */
    listRevisions(options = {}) {
        const limit = options.limit ?? 20;
        // rowid 作为次级排序：两条修订可能落在同一毫秒（一次变更里连续记录时就会），
        // 只按 created_at 排序会让"最新在前"在并列时不稳定，列表看起来自己在重排。
        const rows = options.status
            ? this.stmt("SELECT * FROM revisions WHERE status = ? ORDER BY created_at DESC, rowid DESC LIMIT ?").all(options.status, limit)
            : this.stmt("SELECT * FROM revisions ORDER BY created_at DESC, rowid DESC LIMIT ?").all(limit);
        return rows.map((r) => this.rowToRevision(r));
    }
    rowToRevision(r) {
        let evidenceIds = [];
        try {
            evidenceIds = JSON.parse(String(r.evidence_ids));
        }
        catch {
            evidenceIds = []; // 手工编辑过的行不该让整个台账读不出来
        }
        return {
            id: String(r.id),
            title: String(r.title),
            summary: String(r.summary),
            motivation: String(r.motivation),
            evidenceIds,
            gate: String(r.gate),
            gateRef: String(r.gate_ref),
            gateResult: String(r.gate_result),
            validationScope: String(r.validation_scope),
            uncertainty: String(r.uncertainty),
            cost: String(r.cost),
            effectMetric: String(r.effect_metric),
            effectBefore: r.effect_before == null ? null : Number(r.effect_before),
            effectAfter: r.effect_after == null ? null : Number(r.effect_after),
            effectMeasuredAt: r.effect_measured_at == null ? null : Number(r.effect_measured_at),
            status: String(r.status),
            // 旧库补列后这些字段存在但为 ''，与 null 同一含义：这条修订从未声明过结论。
            component: String(r.component ?? ''),
            verdict: String(r.verdict ?? ''),
            cue: String(r.cue ?? ''),
            lesson: String(r.lesson ?? ''),
            confidence: String(r.confidence ?? ''),
            createdAt: Number(r.created_at),
            updatedAt: Number(r.updated_at),
        };
    }
    /** 删除超过保留期的 forgotten 记忆（清理） */
    /**
     * 找出"带着失败记录"的经验，按失败次数排序。
     *
     * 这里不用 score 阈值：线上库实测 12515 条记忆里**最低分是 0.857**（6/7），
     * 用 `score < 0.5` 筛永远得到 0 条——一个结构性空集。真正在变的是失败**次数**
     * （6 次 / 2 次 / 1 次），所以按 `trials × (1 − score)` 排序并设最小失败次数。
     *
     * @param limit - 最多返回多少条。
     * @param minTrials - 至少被验证过多少次才算有证据。
     * @param minFailures - 至少记录了几次失败。
     * @returns 活跃记忆记录，失败次数多的在前。
     */
    getStrugglingMemories(limit = 20, minTrials = 3, minFailures = 2) {
        return this
            .stmt(`SELECT * FROM memories WHERE status = 'active' AND trials >= ?
         AND ROUND(trials * (1 - score)) >= ?
         ORDER BY ROUND(trials * (1 - score)) DESC, importance DESC, created_at DESC, rowid DESC LIMIT ?`)
            .all(minTrials, minFailures, limit)
            .map((r) => this.rowToRecord(r));
    }
    insertCurriculumTask(input) {
        const now = Date.now();
        const record = {
            id: input.id ?? randomUUID(),
            title: String(input.title ?? '').trim(),
            goal: String(input.goal ?? '').trim(),
            difficulty: Number.isFinite(input.difficulty) ? Math.round(input.difficulty) : 5,
            rationale: String(input.rationale ?? ''),
            status: input.status ?? 'proposed',
            novelty: input.novelty ?? 1,
            score: input.score ?? 0,
            source: input.source ?? 'auto',
            // 未指定 = 需要批准，与列默认值一致：拿不准就不要自动执行。
            // 这里写反过一次（未指定落到 0），那会让"忘了填"变成"可以自动跑生产操作"。
            requiresApproval: input.requiresApproval === undefined || input.requiresApproval ? 1 : 0,
            scope: String(input.scope ?? ''),
            createdAt: now,
            updatedAt: now,
        };
        this.db
            .prepare(`INSERT INTO curriculum_tasks (id, title, goal, difficulty, rationale, status, novelty, score, source,
          requires_approval, scope, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(record.id, record.title, record.goal, record.difficulty, record.rationale, record.status, record.novelty, record.score, record.source, record.requiresApproval, record.scope, now, now);
        return this.getCurriculumTask(record.id);
    }
    getCurriculumTask(id) {
        const row = this.stmt("SELECT * FROM curriculum_tasks WHERE id = ?").get(id);
        return row ? this.rowToTask(row) : undefined;
    }
    listCurriculumTasks(options = {}) {
        const limit = options.limit ?? 50;
        const rows = options.status
            ? this.stmt("SELECT * FROM curriculum_tasks WHERE status = ? ORDER BY score DESC, created_at DESC, rowid DESC LIMIT ?").all(options.status, limit)
            : this.stmt("SELECT * FROM curriculum_tasks ORDER BY created_at DESC, rowid DESC LIMIT ?").all(limit);
        return rows.map((r) => this.rowToTask(r));
    }
    /**
     * 更新课程任务。只有白名单字段生效，未知键被忽略（与 updateRevision 同一约定：
     * 一个拼错的字段名不应该静默写进别的列）。
     *
     * @param id - 任务 id。
     * @param patch - 待更新字段。
     * @returns 更新后的任务；id 不存在时返回 undefined。
     */
    updateCurriculumTask(id, patch = {}) {
        const map = {
            status: "status",
            score: "score",
            novelty: "novelty",
            title: "title",
            goal: "goal",
            difficulty: "difficulty",
            rationale: "rationale",
            requiresApproval: "requires_approval",
            scope: "scope",
            solvedAt: "solved_at",
            distilledAt: "distilled_at",
            distilledRevision: "distilled_revision",
        };
        const sets = [];
        const values = [];
        for (const [key, column] of Object.entries(map)) {
            if (!(key in patch))
                continue;
            sets.push(`${column} = ?`);
            values.push(key === "requiresApproval" ? (patch[key] ? 1 : 0) : patch[key]);
        }
        if (sets.length === 0)
            return this.getCurriculumTask(id);
        sets.push("updated_at = ?");
        values.push(Date.now(), id);
        this.db.prepare(`UPDATE curriculum_tasks SET ${sets.join(", ")} WHERE id = ?`).run(...values);
        return this.getCurriculumTask(id);
    }
    insertScaffold(input) {
        const now = Date.now();
        this.db
            .prepare(`INSERT OR REPLACE INTO scaffolds (task_id, steps, tools, verification, success_criteria, generated_at)
         VALUES (?, ?, ?, ?, ?, ?)`)
            .run(String(input.taskId), JSON.stringify(input.steps ?? []), JSON.stringify(input.tools ?? []), String(input.verification ?? ''), JSON.stringify(input.successCriteria ?? []), now);
        return this.getScaffold(String(input.taskId));
    }
    getScaffold(taskId) {
        const row = this.stmt("SELECT * FROM scaffolds WHERE task_id = ?").get(taskId);
        return row ? this.rowToScaffold(row) : undefined;
    }
    insertRollout(input) {
        const now = Date.now();
        const record = {
            id: input.id ?? randomUUID(),
            taskId: String(input.taskId),
            kind: String(input.kind ?? 'manual'),
            success: input.success ? 1 : 0,
            output: String(input.output ?? ''),
            durationMs: Number.isFinite(input.durationMs) ? Math.round(input.durationMs) : 0,
            createdAt: now,
        };
        this.db
            .prepare(`INSERT INTO rollouts (id, task_id, kind, success, output, duration_ms, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
            .run(record.id, record.taskId, record.kind, record.success, record.output, record.durationMs, now);
        return record;
    }
    listRollouts(taskId) {
        return this
            .stmt("SELECT * FROM rollouts WHERE task_id = ? ORDER BY created_at ASC, rowid ASC")
            .all(taskId)
            .map((r) => this.rowToRollout(r));
    }
    rowToTask(r) {
        return {
            id: String(r.id),
            title: String(r.title),
            goal: String(r.goal),
            difficulty: Number(r.difficulty),
            rationale: String(r.rationale),
            status: String(r.status),
            novelty: Number(r.novelty),
            score: Number(r.score),
            source: String(r.source),
            requiresApproval: Number(r.requires_approval) === 1,
            scope: String(r.scope ?? ''),
            createdAt: Number(r.created_at),
            updatedAt: Number(r.updated_at),
            solvedAt: r.solved_at == null ? null : Number(r.solved_at),
            distilledAt: r.distilled_at == null ? null : Number(r.distilled_at),
            distilledRevision: String(r.distilled_revision ?? ''),
        };
    }
    rowToScaffold(r) {
        const parse = (text, fallback) => {
            try {
                return JSON.parse(text);
            }
            catch {
                return fallback;
            }
        };
        return {
            taskId: String(r.task_id),
            steps: parse(String(r.steps), []),
            tools: parse(String(r.tools), []),
            verification: String(r.verification),
            successCriteria: parse(String(r.success_criteria), []),
            generatedAt: Number(r.generated_at),
        };
    }
    rowToRollout(r) {
        return {
            id: String(r.id),
            taskId: String(r.task_id),
            kind: String(r.kind),
            success: Number(r.success) === 1,
            output: String(r.output),
            durationMs: Number(r.duration_ms),
            createdAt: Number(r.created_at),
        };
    }
    deleteForgottenOlderThan(ts) {
        const res = this
            .stmt("DELETE FROM memories WHERE status = 'forgotten' AND updated_at < ?")
            .run(ts);
        return Number(res.changes);
    }
    // ---------- 成长治理（M6）：画像版本 / 场景 / 对话切片 上限与清理 ----------
    /** 画像版本只保留最近 keep 个；返回删除数 */
    prunePersonaVersions(keep) {
        if (keep <= 0)
            return 0;
        const row = this.stmt("SELECT MAX(ver) m FROM persona_versions").get();
        if (!row || row.m === null)
            return 0;
        const res = this.stmt("DELETE FROM persona_versions WHERE ver <= ?").run(row.m - keep);
        return Number(res.changes);
    }
    /**
     * 场景治理：① 来源记忆大多已失效（活跃比例 < activeRatio）的场景删除；
     * ② 场景总数超过 maxScenes 时删除最旧的。返回删除数。
     */
    pruneScenes(maxScenes, activeRatio) {
        const scenes = this.listScenes(10_000);
        if (scenes.length === 0)
            return 0;
        // 收集所有涉及的记忆 id，批量查询活跃状态（消除 N+1）
        const allIds = new Set();
        const sceneIdsMap = new Map();
        for (const s of scenes) {
            const ids = (s.memoryIds ?? []).filter((id) => typeof id === "string").slice(0, 50);
            sceneIdsMap.set(s.id, ids);
            for (const id of ids)
                allIds.add(id);
        }
        const activeSet = new Set();
        const idList = [...allIds];
        const CHUNK = 500;
        for (let i = 0; i < idList.length; i += CHUNK) {
            const chunk = idList.slice(i, i + CHUNK);
            const marks = chunk.map(() => "?").join(",");
            const rows = this.db
                .prepare(`SELECT id FROM memories WHERE id IN (${marks}) AND status = 'active'`)
                .all(...chunk);
            for (const r of rows)
                activeSet.add(String(r.id));
        }
        const toDelete = [];
        const surviving = [];
        // ① 来源失效的场景
        for (const s of scenes) {
            const ids = sceneIdsMap.get(s.id);
            if (ids.length === 0) {
                surviving.push(s);
                continue;
            }
            let activeCount = 0;
            for (const id of ids) {
                if (activeSet.has(id))
                    activeCount++;
            }
            if (activeCount / ids.length < activeRatio)
                toDelete.push(s.id);
            else
                surviving.push(s);
        }
        // ② 总数上限（删最旧）
        if (surviving.length > maxScenes) {
            const keepCount = Math.max(0, maxScenes);
            for (const s of surviving.slice(keepCount))
                toDelete.push(s.id);
        }
        if (toDelete.length === 0)
            return 0;
        return this.withTransaction(() => {
            let deleted = 0;
            for (let i = 0; i < toDelete.length; i += CHUNK) {
                const chunk = toDelete.slice(i, i + CHUNK);
                const marks = chunk.map(() => "?").join(",");
                const res = this.db.prepare(`DELETE FROM scenes WHERE id IN (${marks})`).run(...chunk);
                deleted += Number(res.changes);
            }
            return deleted;
        });
    }
    /** 清理超过保留期的对话切片文件（conversations/*.jsonl）；返回删除文件数 */
    pruneConversationSlices(olderThanMs, extractedOlderThanMs) {
        const dir = join(this.dir, "conversations");
        let deleted = 0;
        let files = [];
        try {
            files = readdirSync(dir);
        }
        catch {
            return 0;
        }
        let extractedSet = null;
        if (typeof extractedOlderThanMs === "number") {
            try {
                const rows = this.db
                    .prepare("SELECT session_id FROM extract_state WHERE processed_seq >= pending_seq")
                    .all();
                extractedSet = new Set(rows.map((r) => `${safeSegment(String(r.session_id))}.jsonl`));
            }
            catch {
                extractedSet = null;
            }
        }
        for (const f of files) {
            if (!f.endsWith(".jsonl"))
                continue;
            try {
                const mtimeMs = statSync(join(dir, f)).mtimeMs;
                const expired = mtimeMs < olderThanMs;
                const extractedExpired = extractedSet !== null && mtimeMs < extractedOlderThanMs && extractedSet.has(f);
                if (expired || extractedExpired) {
                    unlinkSync(join(dir, f));
                    deleted++;
                }
            }
            catch {
                /* noop */
            }
        }
        try {
            this.db.pragma("wal_checkpoint(TRUNCATE)");
        }
        catch {
            /* noop */
        }
        return deleted;
    }
}
/**
 * jieba 中文分词：内容与查询统一走同一分词器，保证检索一致。
 * 分词器惰性初始化（词典加载有成本）。
 */
let jieba = null;
export function tokenize(text) {
    if (!jieba) {
        try {
            const dictPath = require.resolve("@node-rs/jieba/dict.txt");
            jieba = Jieba.withDict(readFileSync(dictPath));
        }
        catch {
            jieba = null; // 词典加载失败时降级为按空白切分
        }
    }
    try {
        const words = jieba ? jieba.cut(text, false) : text.split(/\s+/);
        return words
            .map((t) => t.replace(/[^\p{L}\p{N}_]/gu, "")) // 清洗标点（FTS5 unicode61 不索引标点）
            .filter((t) => t.length > 0)
            .join(" ");
    }
    catch {
        return text;
    }
}
/**
 * 判定两条记忆"内容重复"的相似度阈值（Jaccard）。
 * 提取期（不写入重复）与召回期（不让重复占用注入槽位）必须用同一个值，
 * 否则会出现"能写进去、却过滤不掉"的不一致。
 */
export const SIMILARITY_THRESHOLD = 0.6;
/**
 * 两条内容的 Jaccard 相似度（基于 {@link tokenize} 后的 token 集合）。
 * 相似度判定的唯一出处，供提取期去重与召回期折叠共用。
 */
/**
 * 既有记忆的 scope 是否覆盖目标 scope —— 判断"这条经验是否已经适用于该范围"。
 *
 * scope 为空串表示**通用**记忆（手工写入、历史遗留、或本来就跨项目成立），
 * 因此它覆盖任何范围；这与 recall 的 scopeRank 把空 scope 视为中性一致。
 * 反过来，目标 scope 为空时只有通用记忆算覆盖：更宽的结论不该被更窄的经验挡住。
 *
 * 去重（isDuplicate）与提取期的"已有记忆"候选都必须用同一规则，
 * 否则同一条经验会在两侧得到不同判定。
 *
 * @param memoryScope 既有记忆记录的 scope（'' = 通用）
 * @param targetScope 待判定内容的 scope
 * @returns 既有记忆是否已覆盖该范围
 */
export function scopeCovers(memoryScope, targetScope) {
    return !memoryScope || memoryScope === targetScope;
}
/**
 * 文本 → token 集合。分词（jieba）是这套相似度里最贵的一步，
 * 所以需要把一个文本和很多文本比较的调用方（例如积压扫描）应当先算一次再复用，
 * 而不是每比较一次就重新分词。
 */
export function tokensOf(text) {
    return new Set(tokenize(text).split(/\s+/).filter(Boolean));
}
/**
 * 已分词集合之间的 Jaccard 相似度。
 *
 * `similarity` 只是它的便捷包装；两处共用同一份计算，
 * 避免"扫描用一套阈值语义、提取用另一套"这种漂移。
 *
 * @param left - 一侧的 token 集合。
 * @param right - 另一侧的 token 集合。
 * @returns 交集除以并集；任一侧为空时返回 0。
 */
export function similarityOfTokens(left, right) {
    if (left.size === 0 || right.size === 0)
        return 0;
    const [small, large] = left.size <= right.size ? [left, right] : [right, left];
    let inter = 0;
    for (const token of small)
        if (large.has(token))
            inter++;
    const union = left.size + right.size - inter;
    return union === 0 ? 0 : inter / union;
}
export function similarity(a, b) {
    return similarityOfTokens(tokensOf(a), tokensOf(b));
}
function safeSegment(id) {
    return id.replace(/[^a-zA-Z0-9_-]/g, "_");
}
function existsSyncSafe(path) {
    try {
        return existsSync(path);
    }
    catch {
        return false;
    }
}
function copyFileSyncSafe(from, to) {
    try {
        copyFileSync(from, to);
    }
    catch {
        /* 备份失败不阻断画像保存 */
    }
}
export function defaultMemoryDir() {
    // 对齐 DSH 的 dsh-home-paths：$DSH_HOME/memory
    return join(resolveDshHome(undefined, process.env), "memory");
}
/**
 * 会话整体是否算"验证通过"：有 turn 且多数 completed。
 * 单个失败 turn 不足以否定整个会话（用户中断、单步超限都会产生失败 turn），
 * 但失败占多数则说明这次协作没有产出可用经验。
 */
function outcomeOk(completed, failed) {
    return completed + failed > 0 && completed * 2 >= completed + failed;
}
//# sourceMappingURL=storage.js.map
