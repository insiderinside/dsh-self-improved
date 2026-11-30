import type { MemoryStore } from "./storage.js";
import type { EmbeddingProvider } from "./recall.js";
export interface ConsolidateSettings {
    /** 参与场景归纳的记忆数上限 */
    sceneMaxMemories: number;
    /** 参与画像合成的记忆数上限 */
    personaMaxMemories: number;
    /** 场景内最大记忆数 */
    sceneBatchSize: number;
}
export interface ConsolidateCallLlm {
    (input: {
        system: string;
        user: string;
        signal: AbortSignal;
    }): Promise<string>;
}
export interface ConsolidateResult {
    scenes: number;
    personaVersion?: number;
}
export declare const SCENE_SYSTEM_PROMPT = "\u4F60\u662F\u8BB0\u5FC6\u7EC4\u7EC7\u8005\u3002\u628A\u7ED9\u51FA\u7684\u539F\u5B50\u8BB0\u5FC6\u5F52\u7EB3\u6210\"\u573A\u666F\u5757\"\uFF08Scenes\uFF09\uFF1A\u6BCF\u4E2A\u573A\u666F\u662F\u8FC7\u53BB\u4E00\u6BB5\u76F8\u5173\u7ECF\u5386\u7684\u5C0F\u8282\uFF0C\u6807\u9898\u7B80\u77ED\uFF084-12 \u5B57\uFF09\uFF0C\u6B63\u6587 3-6 \u884C Markdown \u603B\u7ED3\u3002\n\u53EA\u8F93\u51FA\u4E00\u4E2A JSON \u5BF9\u8C61\uFF1A{\"scenes\":[{\"title\":\"\u6807\u9898\",\"summary\":\"\u6B63\u6587 Markdown\"}]}\uFF0C\u4E0D\u8981\u8F93\u51FA\u5176\u4ED6\u6587\u5B57\u3002";
export declare const PERSONA_SYSTEM_PROMPT = "\u4F60\u662F\u7528\u6237\u753B\u50CF\u5206\u6790\u5E08\u3002\u57FA\u4E8E\u8BB0\u5FC6\u5E93\u4E2D\u7684\u7528\u6237\u76F8\u5173\u8BB0\u5FC6\uFF0C\u7EF4\u62A4\u4E00\u4EFD\u7CBE\u70BC\u7684\u7528\u6237\u753B\u50CF\uFF08Markdown\uFF09\uFF1A\n- \u7ED3\u6784\uFF1A## \u57FA\u672C\u4FE1\u606F / ## \u504F\u597D\u4E0E\u4E60\u60EF / ## \u5DE5\u4F5C\u65B9\u5F0F / ## \u5DF2\u77E5\u7EA6\u5B9A\n- \u53EA\u5199\u6709\u4F9D\u636E\u7684\u5185\u5BB9\uFF0C\u6807\u6CE8\u6765\u6E90\u7C7B\u578B\uFF08\u4E8B\u5B9E/\u504F\u597D\uFF09\uFF1B\u6CA1\u6709\u7684\u5185\u5BB9\u7559\u7A7A\u5C0F\u8282\u3002\n- \u8F93\u51FA\u4E3A\u7EAF Markdown \u6587\u672C\uFF0C\u4E0D\u8981 JSON\u3001\u4E0D\u8981\u89E3\u91CA\u3002";
export declare class Consolidator {
    private readonly store;
    private readonly settings;
    private readonly callLlm;
    private readonly embedding;
    constructor(store: MemoryStore, settings: ConsolidateSettings, callLlm: ConsolidateCallLlm, embedding?: EmbeddingProvider | null);
    /** 归纳场景 + 合成画像（内部各自独立失败不影响另一项） */
    consolidate(): Promise<ConsolidateResult>;
    /** L2：把记忆分批归纳为场景块 */
    private groupScenes;
    /** L3：基于 top 记忆 + 上一版画像合成新画像 */
    private synthesizePersona;
}
//# sourceMappingURL=consolidate.d.ts.map