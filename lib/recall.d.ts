/**
 * 召回服务（M3）：关键词（jieba+FTS5 BM25）+ 可选向量（sqlite-vec）+ 混合（RRF 融合）。
 *
 * embedding 可插拔：未配置 embedding 时退化为纯关键词召回；
 * 混合召回需要 embedding provider 与已写入的向量（M2 提取管线可选地回填向量）。
 */
import type { MemoryStore } from "./storage.js";
export type RecallStrategy = "keyword" | "hybrid";
export interface RecallSettings {
    strategy: RecallStrategy;
    maxResults: number;
    /** 关键词 BM25 分数阈值（bm25 越小越相关；0 = 不过滤） */
    scoreThreshold: number;
    timeoutMs: number;
}
export interface EmbeddingProvider {
    /** 把文本批量转为向量；失败抛错由调用方降级 */
    embed(texts: string[]): Promise<number[][]>;
}
export interface RecallHit {
    id: string;
    kind: string;
    content: string;
    importance: number;
    /** 融合后的相关分（越大越相关） */
    score: number;
    /** L3 结果成功率 0..1（候选池内用于重排） */
    evidenceScore: number;
    /** L3 已观测结果次数；0 = 尚未验证 */
    trials: number;
    /** L4：该记忆的有效性范围；空串 = 未限定 */
    scope: string;
}
/**
 * 创建 OpenAI 兼容的 embedding provider（POST {baseUrl}/embeddings）。
 * 未配置 baseUrl 时返回 null（纯关键词模式）。
 */
export declare function createOpenAiEmbedding(config: {
    baseUrl?: string;
    apiKey?: string;
    model?: string;
    dimensions?: number;
    timeoutMs?: number;
}): EmbeddingProvider | null;
export declare class RecallService {
    private readonly store;
    private readonly settings;
    private readonly embedding;
    constructor(store: MemoryStore, settings: RecallSettings, embedding?: EmbeddingProvider | null);
    /** 检索入口：策略路由 + 超时降级（失败返回空，绝不阻塞回合） */
    search(query: string, options?: {
        maxResults?: number;
        /** L4：当前会话的工作目录；跨范围命中降权而非删除 */
        scope?: string;
    }): Promise<RecallHit[]>;
    /** 关键词召回（BM25，jieba 分词；OR 语义保证口语化查询也能命中，按 BM25 排序） */
    private keywordSearch;
    /** 混合召回：关键词 + 向量，RRF 融合 */
    private hybridSearch;
    /** 向量召回（含回填：新内容先写入 embedding 再检索，保证冷启动可用） */
    private vectorSearch;
}
/** 渲染注入块（纯函数，供测试与 agent/pre-step 注入使用） */
/**
 * Renders the injected recall block.
 *
 * @param hits - Ranked recall hits, highest first.
 * @param maxHits - Maximum lines to render.
 * @param currentScope - Working directory of the session being injected into. Hits
 *   stored under a different non-empty scope are labelled with their origin, so a
 *   lesson learned elsewhere is not applied silently outside its valid scope.
 *   Omitting it renders as before.
 * @returns The block text, or an empty string when there is nothing to inject.
 */
export declare function renderRecallBlock(hits: RecallHit[], maxHits?: number, currentScope?: string): string;
//# sourceMappingURL=recall.d.ts.map