import { similarity, SIMILARITY_THRESHOLD } from "./storage.js";
/**
 * 创建 OpenAI 兼容的 embedding provider（POST {baseUrl}/embeddings）。
 * 未配置 baseUrl 时返回 null（纯关键词模式）。
 */
export function createOpenAiEmbedding(config) {
    const baseUrl = (config.baseUrl ?? "").trim().replace(/\/+$/, "");
    const model = (config.model ?? "").trim();
    if (!baseUrl || !model)
        return null;
    const timeoutMs = config.timeoutMs ?? 10_000;
    const dimensions = config.dimensions ?? 1024;
    return {
        async embed(texts) {
            const response = await fetch(`${baseUrl}/embeddings`, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}),
                },
                body: JSON.stringify({ model, input: texts }),
                signal: AbortSignal.timeout(timeoutMs),
            });
            if (!response.ok)
                throw new Error(`embedding HTTP ${response.status}`);
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const json = await response.json();
            const data = json?.data;
            if (!Array.isArray(data))
                throw new Error("embedding response missing data");
            return data.map((d) => {
                const emb = d?.embedding;
                if (!Array.isArray(emb) || emb.length === 0)
                    throw new Error("embedding item missing embedding");
                const vec = emb.slice(0, dimensions).map(Number);
                return vec;
            });
        },
    };
}
export class RecallService {
    store;
    settings;
    embedding;
    constructor(store, settings, embedding = null) {
        this.store = store;
        this.settings = settings;
        this.embedding = embedding;
    }
    /** 检索入口：策略路由 + 超时降级（失败返回空，绝不阻塞回合） */
    async search(query, options = {}) {
        if (!query.trim())
            return [];
        const maxResults = options.maxResults ?? this.settings.maxResults;
        try {
            const deadline = AbortSignal.timeout(this.settings.timeoutMs);
            // 关键词路径是同步 DB 查询；向量/混合路径可能涉及外部调用
            const result = this.settings.strategy === "hybrid" && this.embedding
                ? await this.hybridSearch(query, maxResults, deadline)
                : await this.keywordSearch(query, maxResults, deadline);
            // 时间分片内 abort 检查（防外部调用挂起）
            deadline.throwIfAborted();
            // L4：按当前会话的工作目录重排，跨范围经验降权（不删除）
            const ranked = options.scope ? rankByScope(result, options.scope, maxResults) : result;
            // 只有真正返回给调用方（= 会被注入使用）的命中才记为"用过"，
            // 使衰减评分的 access 因子反映实际复用而非检索次数
            this.store.bumpAccessCount(ranked.map((h) => h.id));
            return ranked;
        }
        catch (error) {
            console.warn("[dsh-self-improved] recall degraded:", String(error));
            return [];
        }
    }
    /** 关键词召回（BM25，jieba 分词；OR 语义保证口语化查询也能命中，按 BM25 排序） */
    async keywordSearch(query, limit, signal) {
        signal?.throwIfAborted?.();
        const pool = Math.max(limit * 3, 10);
        const hits = this.store.searchMemories(query, { limit: pool, matchAny: true });
        // 先在完整候选池内排序，再折叠近似重复——折叠放在截断之前，
        // 被去掉的重复位置由池中下一条不同内容补上（而不是白白少一条记忆）。
        const ranked = rankByEvidence(hits
            .filter((h) => this.settings.scoreThreshold <= 0 || h.score <= this.settings.scoreThreshold)
            .map((h) => toRecallHit(h, h.score)), pool);
        return dropNearDuplicates(ranked, limit);
    }
    /** 混合召回：关键词 + 向量，RRF 融合 */
    async hybridSearch(query, limit, signal) {
        const pool = Math.max(limit * 3, 10);
        const [keywordHits, vectorHits] = await Promise.all([
            this.keywordSearch(query, pool, signal),
            this.vectorSearch(query, pool, signal),
        ]);
        return dropNearDuplicates(rrfFuse([keywordHits, vectorHits], pool), limit);
    }
    /** 向量召回（含回填：新内容先写入 embedding 再检索，保证冷启动可用） */
    async vectorSearch(query, limit, signal) {
        if (!this.embedding)
            return [];
        signal?.throwIfAborted?.();
        const vectors = await this.embedding.embed([query]);
        signal?.throwIfAborted?.();
        const vector = vectors?.[0];
        if (!vector)
            return [];
        const neighbors = this.store.vectorSearch(vector, limit);
        if (neighbors.length === 0)
            return [];
        const ids = neighbors.map((n) => n.memoryId);
        let byId;
        if (typeof this.store.getMemoriesByIds === "function") {
            const records = this.store.getMemoriesByIds(ids);
            byId = new Map(records.map((r) => [r.id, r]));
        }
        else {
            byId = new Map();
            for (const id of ids) {
                if (byId.has(id))
                    continue;
                const rec = this.store.getMemory(id);
                if (rec)
                    byId.set(id, rec);
            }
        }
        const out = [];
        for (const n of neighbors) {
            const record = byId.get(n.memoryId);
            if (record && record.status === "active") {
                out.push({
                    id: record.id,
                    kind: record.kind,
                    content: record.content,
                    importance: record.importance,
                    score: 1 / (1 + n.distance),
                    evidenceScore: record.score ?? 0,
                    trials: record.trials ?? 0,
                    scope: record.scope ?? "",
                });
            }
        }
        return out;
    }
}
function toRecallHit(h, score) {
    return {
        id: h.id,
        kind: h.kind,
        content: h.content,
        importance: h.importance,
        score,
        evidenceScore: h.evidenceScore ?? 0,
        trials: h.trials ?? 0,
        scope: h.scope ?? "",
    };
}
/**
 * L4：有效性范围判定。
 *
 * 论文 §3.5.4 把 "applies a sound lesson outside its valid scope" 列为 L4 的典型失效：
 * 经验本身没错，错的是把它用在来源环境之外。因此**不删除**跨范围记忆，只降权——
 * 删除会丢掉可能仍然有用的知识，而跨项目经验往往恰好是最该被验证的那类。
 *
 * 空的 scope 视为"未限定"（老数据与通用经验），保持中性，不受影响。
 *
 * @param hit 召回命中（带 scope）
 * @param scope 当前会话的工作目录；未提供表示不启用范围判定
 */
function scopeRank(hit, scope) {
    const own = hit.scope ?? "";
    if (!scope || !own || own === scope)
        return 1;
    return 0.5;
}
/**
 * L3：在已按相关度筛出的候选池内，用证据重排。
 *
 * 候选池本来就已经是相关结果（BM25 取 limit*3 后过滤），所以在池内按学习价值排序不会把
 * 不相关记忆拉进来。三档：
 *   已验证有效（trials>0, score 高）→ 排前（exploit）
 *   尚未验证（trials=0）→ 中性（explore，给新经验被使用的机会）
 *   已验证无效（score 低）→ 排后（避免重复踩坑）
 * 同档内保持 BM25 原序，相关度仍是第一决定因素。
 */
function rankByEvidence(hits, limit) {
    return hits
        .map((hit, rank) => ({ hit, rank }))
        .sort((a, b) => evidenceRank(b.hit) - evidenceRank(a.hit) || a.rank - b.rank)
        .slice(0, limit)
        .map((v) => v.hit);
}
/** 证据排序键：未验证取 0.5 中性，已验证用实际成功率 */
function evidenceRank(hit) {
    return (hit.trials ?? 0) > 0 ? Math.max(0, Math.min(1, hit.evidenceScore ?? 0)) : 0.5;
}
/**
 * L4：按 scope 重排。综合分 = 证据分 × 范围分，同分保持原序（相关度仍是首要因素）。
 * 跨范围命中不会被丢弃——只是排在同等相关度、同证据强度的本地经验之后。
 */
function rankByScope(hits, scope, limit) {
    return hits
        .map((hit, rank) => ({ hit, rank }))
        .sort((a, b) => rankOf(b.hit, scope) - rankOf(a.hit, scope) || a.rank - b.rank)
        .slice(0, limit)
        .map((v) => v.hit);
}
function rankOf(hit, scope) {
    return evidenceRank(hit) * scopeRank(hit, scope);
}
/**
 * 折叠内容近似的命中，只保留排序最高的那条。
 *
 * 重复记忆（同一偏好被多次提取、措辞略有不同）会占满注入槽位，
 * 把真正不同的记忆挤出去——这是"保留"层面的失效，不是检索失败。
 * 入参已按相关度/证据排序，因此每组保留的就是最好的那条。
 */
function dropNearDuplicates(hits, limit) {
    const kept = [];
    for (const hit of hits) {
        if (kept.some((k) => similarity(k.content, hit.content) > SIMILARITY_THRESHOLD))
            continue;
        kept.push(hit);
        if (kept.length >= limit)
            break;
    }
    return kept;
}
/** 倒数排名融合（RRF）：k=60，合并多路结果按融合分排序 */
function rrfFuse(lists, limit) {
    const scores = new Map();
    const K = 60;
    for (const list of lists) {
        list.forEach((hit, rank) => {
            const existing = scores.get(hit.id);
            const contribution = 1 / (K + rank + 1);
            if (existing) {
                existing.score += contribution;
                // 保留更高的重要度
                if (hit.importance > existing.hit.importance)
                    existing.hit = hit;
            }
            else {
                scores.set(hit.id, { hit, score: contribution });
            }
        });
    }
    return [...scores.values()]
        .sort((a, b) => b.score - a.score)
        .slice(0, limit)
        .map((v) => ({ ...v.hit, score: v.score }));
}
/**
 * 渲染注入块（纯函数，供测试与 agent/pre-step 注入使用）。
 *
 * `currentScope` 传入当前会话的工作目录。来自**其他**范围且非通用的命中会标注来源：
 * scopeRank 只做跨范围降权，降权并不说明"这条经验是在别处学到的"，模型仍可能把 A 项目
 * 的教训套用到 B 项目——论文 §3.5.4 把这种情形列为独立的失败原因
 * "applies a sound lesson outside its valid scope"。同范围与无范围的命中不加标注，
 * 避免在常见情况下制造噪音。调用方省略 `currentScope` 时行为与旧版一致。
 */
export function renderRecallBlock(hits, maxHits = 5, currentScope = "") {
    if (hits.length === 0)
        return "";
    const lines = hits.slice(0, maxHits).map((h) => {
        const scope = h.scope ?? "";
        const origin = currentScope && scope && scope !== currentScope
            ? `（来自工作范围 ${scope}，与当前会话不同）`
            : "";
        return `- [${kindLabel(h.kind)}] ${h.content}（重要度 ${h.importance}/10）${origin}`;
    });
    return `【相关记忆】\n${lines.join("\n")}`;
}
function kindLabel(kind) {
    switch (kind) {
        case "fact":
            return "事实";
        case "preference":
            return "偏好";
        case "event":
            return "事件";
        case "instruction":
            return "指令";
        default:
            return kind;
    }
}
//# sourceMappingURL=recall.js.map
