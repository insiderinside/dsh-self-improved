/**
 * L1 提取管线（M2）：消费 L0 切片 → LLM 提取原子记忆 → 校验/去重 → 入库。
 *
 * 设计要点（吸取 dsh-tdai-memory 教训）：
 * - LLM 输出必须经 JSON 严格校验 + 兜底降级（坏输出 → 原文摘要），绝不静默失败；
 * - 提取绝不阻塞主对话（由调用方决定 await 时机）；
 * - 内容/查询统一 jieba 分词，去重用 token 重叠度。
 */
import type { MemoryStore, MemoryKind } from "./storage.js";
import type { EmbeddingProvider } from "./recall.js";
export interface ExtractedMemoryDraft {
    kind: MemoryKind;
    content: string;
    importance: number;
}
/** LLM 调用抽象：输入提示词，返回模型文本（由宿主用 ctx.llm.stream 实现，测试可注入假实现） */
export interface ExtractCallLlm {
    (input: {
        system: string;
        user: string;
        sessionId: string;
        signal: AbortSignal;
    }): Promise<string>;
}
export interface ExtractSettings {
    enabled: boolean;
    /** 定时轮询间隔（分钟） */
    intervalMinutes: number;
    /** 单次提取输入字符上限（超出取头尾） */
    batchMaxChars: number;
    maxOutputTokens: number;
    timeoutMs: number;
    /** 去重：与已有记忆 token 重叠度过高则跳过 */
    dedup: boolean;
    /** L4 选择性保留：把同范围内已有的相关记忆交给提取器做语义去重 */
    existingContext?: boolean;
    /** 上述列表最多列出多少条（0 = 关闭） */
    existingContextLimit?: number;
    /** 灰度区仲裁：相似但不足以判定重复的草稿，交给 LLM 判断等价/合并/共存 */
    arbitrate?: boolean;
    /** 坏 JSON 时回退为"原文摘要"记忆，而不是静默丢弃 */
    fallbackOnBadJson: boolean;
    /** 丢弃重要度低于该值的提取结果（降噪） */
    minImportance: number;
    /** headless 一次性运行：flush 时同步排空（防 5s 关停超时） */
    flushDrain: boolean;
    /** L4 失败归因阈值 */
    failureMinOccurrences: number;
}
export interface ExtractPumpResult {
    sessions: number;
    memories: number;
    skipped: number;
    /** 进入灰度区仲裁的草稿数 */
    arbitrated: number;
    /** 其中被合并为一条更完整记忆的数量 */
    merged: number;
    errors: number;
}
export declare const EXTRACT_SYSTEM_PROMPT = "\u4F60\u662F\u957F\u671F\u8BB0\u5FC6\u63D0\u53D6\u5668\u3002\u4F60\u7684\u4EFB\u52A1\u662F\u4ECE\u5BF9\u8BDD\u4E2D\u63D0\u53D6\"\u503C\u5F97\u957F\u671F\u8BB0\u4F4F\"\u7684\u539F\u5B50\u8BB0\u5FC6\u3002\n\n\u8981\u6C42\uFF1A\n1. \u53EA\u8F93\u51FA\u4E00\u4E2A JSON \u5BF9\u8C61\uFF0C\u4E0D\u8981\u8F93\u51FA\u4EFB\u4F55\u5176\u4ED6\u6587\u5B57\u3001\u89E3\u91CA\u6216\u4EE3\u7801\u5757\u6807\u8BB0\u3002\n2. JSON \u7ED3\u6784\u56FA\u5B9A\u4E3A\uFF1A{\"memories\":[{\"kind\":\"fact|preference|event|instruction\",\"content\":\"\u4E00\u53E5\u8BDD\",\"importance\":1-10}]}\n3. kind \u542B\u4E49\uFF1Afact=\u5BA2\u89C2\u4E8B\u5B9E\uFF1Bpreference=\u7528\u6237\u504F\u597D/\u4E60\u60EF\uFF1Bevent=\u53D1\u751F\u7684\u4E8B\u4EF6\uFF1Binstruction=\u7ED9\u672A\u6765 AI \u7684\u6307\u4EE4/\u7EA6\u5B9A\u3002\n4. content \u5FC5\u987B\u662F\u72EC\u7ACB\u53EF\u68C0\u7D22\u7684\u4E00\u53E5\u8BDD\uFF08\u7B2C\u4E09\u4EBA\u79F0\u3001\u4E0D\u542B\"\u6211\u8BF4/\u7528\u6237\u8BF4\"\uFF09\uFF0C\u4E0D\u8D85\u8FC7 80 \u5B57\u3002\n5. importance 1-10\uFF1A\u5BF9\u957F\u671F\u534F\u4F5C\u4EF7\u503C\u8D8A\u9AD8\u5206\u8D8A\u9AD8\uFF1B\u7410\u788E\u5BD2\u6684\u4E0D\u63D0\u53D6\u3002\n6. \u4E0D\u63D0\u53D6\uFF1AAPI \u5BC6\u94A5\u3001\u5BC6\u7801\u3001\u4EE4\u724C\u7B49\u654F\u611F\u51ED\u636E\uFF1B\u4E34\u65F6\u6027\u5185\u5BB9\u3002\n7. \u6CA1\u6709\u503C\u5F97\u8BB0\u4F4F\u7684\u5185\u5BB9\u65F6\u8F93\u51FA {\"memories\":[]}\u3002";
export declare class Extractor {
    private readonly store;
    private readonly settings;
    private readonly callLlm;
    private readonly embedding;
    constructor(store: MemoryStore, settings: ExtractSettings, callLlm: ExtractCallLlm, embedding?: EmbeddingProvider | null);
    /** 处理所有有待处理切片的会话；返回汇总。防重入 + 节流。 */
    pump(): Promise<ExtractPumpResult>;
    private pumping;
    private lastPumpAt;
    private extractForSession;
    /** 解析并校验 LLM 输出；坏输出走兜底（fallbackOnBadJson 时） */
    parseMemories(text: string, sourceSummary: string): ExtractedMemoryDraft[];
    /** 基础去重：与最近命中的记忆做 jieba token 重叠度判断 */
    private isDuplicate;
}
//# sourceMappingURL=extract.d.ts.map