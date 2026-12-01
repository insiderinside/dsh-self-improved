import { similarityOfTokens, tokensOf, SIMILARITY_THRESHOLD, scopeCovers } from "./storage.js";
import { repeatedFailures, describePattern } from "./failure.js";
export const EXTRACT_SYSTEM_PROMPT = `你是长期记忆提取器。你的任务是从对话中提取"值得长期记住"的原子记忆。

要求：
1. 只输出一个 JSON 对象，不要输出任何其他文字、解释或代码块标记。
2. JSON 结构固定为：{"memories":[{"kind":"fact|preference|event|instruction","content":"一句话","importance":1-10}]}
3. kind 含义：fact=客观事实；preference=用户偏好/习惯；event=发生的事件；instruction=给未来 AI 的指令/约定。
4. content 必须是独立可检索的一句话（第三人称、不含"我说/用户说"），不超过 80 字。
5. importance 1-10：对长期协作价值越高分越高；琐碎寒暄不提取。
6. 不提取：API 密钥、密码、令牌等敏感凭据；临时性内容。
7. 用户消息末尾若给出"重复失败模式"，为每条模式提取一条 kind=instruction 的经验，说明该工具在什么错误下应改变做法；不要臆断根因，只描述观察到的重复事实。
8. 没有值得记住的内容时输出 {"memories":[]}。`;
// 末尾的 \b 曾让 `password: <值>` 漏网：分隔符 ':' 后跟空格时，两个非单词字符
// 之间不存在词边界，整个分支因此不匹配——最典型的 "password: hunter2" 反而没被拦住。
// 改为要求分隔符后必须跟一个非空值字符；"绝不将 token 写入文件" 这类不含分隔符的
// 正当记忆仍然保留。
/** 凭据形态的内容一律不落盘；导出继承清单时复用同一判据（清单是会在机器间流转的文件）。 */
export const SENSITIVE_RE = /(sk-[A-Za-z0-9]{8,}|\b(?:api[_-]?key|password|token)\s*[:=]\s*\S)/i;
/**
 * 用批次文本检索既有记忆时截取的查询长度。批次原文可达 `batchMaxChars`，
 * 整段丢给 FTS 既慢又会被常见词冲淡，因此只取开头一段作为查询。
 */
const EXISTING_QUERY_CHARS = 1200;
/**
 * 取与本批次相关的既有记忆，交给提取器做**语义**去重。
 *
 * 词面阈值解决不了"同一条规则被反复提取成措辞各异的版本"：实测 12 条
 * "重启需批准"彼此的词面相似度只有 0.06–0.85，而本部署没有 embedding。
 * 判断"语义等价"正是 LLM 擅长而 Jaccard 不擅长的事，因此把候选交给它，
 * 让它决定——但**必须**保住附加条件（见 EXISTING_RULE）。
 *
 * 只在同一 scope 内比较：不同 scope 的同内容记忆表示"该经验在另一个项目里
 * 也成立"，是有意义的新知识，不是重复（与 isDuplicate 的判定保持一致）。
 *
 * @param store 记忆存储
 * @param batchText 本批次渲染后的对话文本
 * @param scope 当前工作范围（会话 cwd）
 * @param limit 最多列出多少条
 * @returns 渲染好的列表，无候选时返回空串
 */
const MAX_EXISTING_QUERY_TERMS = 28;
function renderExisting(store, batchText, scope, limit) {
    const raw = String(batchText).slice(0, EXISTING_QUERY_CHARS).trim();
    if (!raw || limit <= 0)
        return "";
    const terms = [...tokensOf(raw)]
        .sort((a, b) => b.length - a.length)
        .slice(0, MAX_EXISTING_QUERY_TERMS);
    const query = terms.join(" ");
    if (!query)
        return "";
    let hits;
    try {
        // OR 语义：重复记忆的措辞几乎总是不同，AND 会只命中它自己（M10 实测候选 0）。
        hits = store.searchMemories(query, { limit: limit * 3, matchAny: true });
    }
    catch {
        return ""; // 检索失败不应阻断提取
    }
    const same = hits.filter((h) => scopeCovers(h.scope ?? "", scope)).slice(0, limit);
    if (same.length === 0)
        return "";
    return same.map((h) => `- [${h.kind}] ${h.content}`).join("\n");
}
/**
 * 交给提取器的去重规则。第二句是关键：没有它，模型可能因为"主题已存在"
 * 而丢掉新出现的条件，那正是论文 §3.5.4 警告的失效（保留新行为却牺牲既有能力）。
 */
/**
 * 灰度区下沿：相似度落在 (GRAY_ZONE_FLOOR, SIMILARITY_THRESHOLD] 的既有记忆
 * 既不像重复到可以丢弃，也不像无关到可以忽略。
 *
 * 实测该区间的取舍：400 条活跃记忆的抽样中，0.45-0.6 有 78 个近重复对，
 * 而 >0.6 只有 30 个——重复主要住在这里。但逐个读完这 78 对后，约 4% 是
 * "超集 vs 子集"（一方多带条件、原因或适用页面），用阈值丢弃会**丢掉信息**，
 * 且这些例子散布在 0.458-0.538，没有任何阈值能把它们切开。
 * 因此这里不调阈值，而是把判断交给 LLM，并要求它**合并而不是丢弃**。
 */
const GRAY_ZONE_FLOOR = 0.45;
/** 单批次最多做几次灰度区仲裁，避免一次提取触发大量额外调用 */
const MAX_ARBITRATIONS_PER_BATCH = 5;
/**
 * 灰度区仲裁提示。核心要求是 merge 时**不许丢任何一方的限制**：
 * 论文 §3.5.4 把"保留新行为却牺牲既有能力"列为失效模式，而超集/子集合并
 * 正是最容易触发它的地方。
 */
const ARBITER_SYSTEM_PROMPT = `你是记忆去重仲裁器。给定一条"待写入的新记忆"和若干条"已有记忆"，判断关系。
只输出一个 JSON 对象，不要任何其他文字或代码块标记：
{"action":"skip|keep|merge","target":1,"content":"..."}
- skip：新记忆与某条已有记忆语义等价，且**没有**新增任何条件、例外、约束或原因 → 不写入。
- keep：新记忆讲的是**另一件事** → 原样写入。
- merge：新记忆与第 target 条讲同一件事，但某一方**带有另一方没有的**条件、例外、约束、原因或具体取值 → 输出合并后的完整句子。
判据：条件包括适用范围、前置条件、例外、原因、具体取值。**宁可 keep，也不要丢掉条件。**`;
const EXISTING_RULE = `若草稿与上面某一条**语义等价**，不要重复输出。` +
    `但如果草稿包含上面**没有的**条件、例外或约束，必须输出——` +
    `可以把已有内容与新增条件合并成一句完整的话，不要因为"主题已存在"就丢弃新的限制。`;
export class Extractor {
    store;
    settings;
    callLlm;
    embedding;
    constructor(store, settings, callLlm, embedding = null) {
        this.store = store;
        this.settings = settings;
        this.callLlm = callLlm;
        this.embedding = embedding;
    }
    /** 处理所有有待处理切片的会话；返回汇总。防重入 + 节流。 */
    async pump() {
        if (!this.settings.enabled)
            return { sessions: 0, memories: 0, skipped: 0, arbitrated: 0, arbitrateFailed: 0, merged: 0, errors: 0 };
        if (this.pumping)
            return { sessions: 0, memories: 0, skipped: 0, arbitrated: 0, arbitrateFailed: 0, merged: 0, errors: 0 };
        const now = Date.now();
        if (now - this.lastPumpAt < MIN_PUMP_INTERVAL_MS)
            return { sessions: 0, memories: 0, skipped: 0, arbitrated: 0, arbitrateFailed: 0, merged: 0, errors: 0 };
        this.pumping = true;
        this.lastPumpAt = now;
        try {
            const pending = this.store.pendingSessions();
            let memories = 0;
            let skipped = 0;
            let arbitrated = 0;
            let arbitrateFailed = 0;
            let merged = 0;
            let errors = 0;
            for (const p of pending) {
                try {
                    const r = await this.extractForSession(p.sessionId, p.processedSeq, p.pendingSeq, p.scope);
                    memories += r.memories;
                    skipped += r.skipped;
                    arbitrated += r.arbitrated ?? 0;
                    arbitrateFailed += r.arbitrateFailed ?? 0;
                    merged += r.merged ?? 0;
                }
                catch (error) {
                    errors++;
                    console.warn("[dsh-self-improved] extract failed for", p.sessionId, error instanceof Error ? error.message : String(error));
                }
            }
            return { sessions: pending.length, memories, skipped, arbitrated, arbitrateFailed, merged, errors };
        }
        finally {
            this.pumping = false;
        }
    }
    pumping = false;
    lastPumpAt = 0;
    async extractForSession(sessionId, fromSeq, toSeq, scope = "") {
        const slices = this.store.readSlices(sessionId, fromSeq, toSeq);
        if (slices.length === 0) {
            // 无新内容也推进水位，避免反复空转
            this.store.advanceProcessed(sessionId, toSeq);
            return { memories: 0, skipped: 0 };
        }
        const user = renderPrompt(slices, this.settings.batchMaxChars);
        // L4 失败归因：把本批次里反复出现的工具失败作为"待沉淀的经验"交给提取器。
        // 会话级证据（L3）只知道"这个会话成败如何"，而这里能给出
        // "哪个工具、在哪一步、以什么错误反复失败"——这才是可复用的经验。
        const failures = repeatedFailures(slices, this.settings.failureMinOccurrences);
        const parts = [user];
        if (failures.length > 0)
            parts.push(`【重复失败模式（L4 归因，请据此提取 instruction 类型的经验）】\n${failures.map((f) => `- ${describePattern(f)}`).join("\n")}`);
        // L4 选择性保留：把同一范围内已有的相关记忆交给提取器做语义去重。
        // 词面阈值抓不住"措辞各异的同主题冗余"，而语义判断是 LLM 的强项。
        const existing = this.settings.existingContext
            ? renderExisting(this.store, user, scope, this.settings.existingContextLimit ?? 0)
            : "";
        if (existing)
            parts.push(`【已存在的记忆（同一工作范围）】\n${existing}\n\n${EXISTING_RULE}`);
        const prompt = parts.join("\n\n");
        const signal = AbortSignal.timeout(this.settings.timeoutMs);
        const text = await this.callLlm({ system: EXTRACT_SYSTEM_PROMPT, user: prompt, sessionId, signal });
        const drafts = this.parseMemories(text, prompt);
        let memories = 0;
        let skipped = 0;
        let arbitrated = 0;
        let arbitrateFailed = 0;
        let merged = 0;
        const toInsert = [];
        for (let draft of drafts) {
            if (draft.importance < this.settings.minImportance) {
                skipped++; // 低价值噪音直接丢弃（降噪）
                continue;
            }
            const draftTokens = this.settings.dedup ? tokensOf(draft.content) : null;
            let near = [];
            if (this.settings.dedup) {
                if (toInsert.some((item) => similarityOfTokens(draftTokens, item.tokens) > SIMILARITY_THRESHOLD)) {
                    skipped++;
                    continue;
                }
                const scored = this.scoredCandidatesFor(draft, scope, draftTokens);
                if (scored.some((c) => c.sim > SIMILARITY_THRESHOLD)) {
                    skipped++;
                    continue;
                }
                if (this.settings.arbitrate && arbitrated < MAX_ARBITRATIONS_PER_BATCH) {
                    near = scored
                        .filter((c) => c.sim > GRAY_ZONE_FLOOR)
                        .sort((a, b) => b.sim - a.sim)
                        .slice(0, 3)
                        .map((c) => c.hit);
                }
            }
            // 灰度区：词面判不了，交给 LLM 决定"等价则跳过 / 带新条件则合并 / 无关则共存"。
            // 用合并而非丢弃，是因为实测有些近重复对是超集/子集，硬丢会丢条件。
            let supersedes = "";
            if (near.length > 0) {
                arbitrated++;
                const verdict = await this.arbitrate(draft, near, sessionId, signal);
                // 仲裁失败此前与"模型判定 keep"无法区分：两者都返回 keep，于是整批
                // 调用失败会看起来像"模型全部拒绝"。分开计数后才看得见。
                if (verdict.failed)
                    arbitrateFailed++;
                if (verdict.action === "skip") {
                    skipped++;
                    continue;
                }
                if (verdict.action === "merge") {
                    // 合并后的句子必须同时保住两边的限制（提示里已强制），
                    // 并用 supersedes 记录它取代了哪一条，保持可审计。
                    draft = { ...draft, content: verdict.content };
                    supersedes = near[verdict.target - 1].id;
                    merged++;
                }
            }
            toInsert.push({
                draft,
                supersedes,
                tokens: supersedes || !draftTokens ? tokensOf(draft.content) : draftTokens,
            });
        }
        // L3：记忆归属来源会话，后续该会话的 turn/end 结果成为它的证据
        // L4：同时记录产出它的切片序号区间，使"保留的变更"可回溯到原始证据
        const writeBatch = () => {
            const out = [];
            for (const item of toInsert) {
                const record = this.store.insertMemory({
                    ...item.draft,
                    // `supersedes` 以 "" 初始化表示"没有取代任何东西"；直接透传会让空串落库，
                    // 使这一列同时存在 NULL 与 "" 两种"空"，后续统计（如"有多少条发生过合并"）
                    // 会把 870 条普通记忆算成合并结果。空串统一写成 NULL。
                    supersedes: item.supersedes || undefined,
                    sourceSession: sessionId,
                    scope,
                    evidenceFrom: fromSeq,
                    evidenceTo: toSeq,
                });
                if (item.supersedes)
                    this.store.setMemoryStatus(item.supersedes, "corrected"); // 旧行保留但标记为已被取代
                out.push({ content: record.content, id: record.id });
            }
            this.store.advanceProcessed(sessionId, toSeq);
            return out;
        };
        const inserted = typeof this.store.withTransaction === "function"
            ? this.store.withTransaction(writeBatch)
            : writeBatch();
        memories = inserted.length;
        // 向量回填（可选）：配置了 embedding 时写入，供混合检索
        if (inserted.length > 0 && this.embedding) {
            try {
                const vectors = await this.embedding.embed(inserted.map((m) => m.content));
                const writeVectors = () => {
                    inserted.forEach((m, i) => {
                        if (vectors[i]?.length)
                            this.store.upsertEmbedding(m.id, vectors[i]);
                    });
                };
                if (typeof this.store.withTransaction === "function")
                    this.store.withTransaction(writeVectors);
                else
                    writeVectors();
            }
            catch (error) {
                console.warn("[dsh-self-improved] embedding backfill skipped:", String(error));
            }
        }
        return { memories, skipped, arbitrated, arbitrateFailed, merged };
    }
    /** 解析并校验 LLM 输出；坏输出走兜底（fallbackOnBadJson 时） */
    parseMemories(text, sourceSummary) {
        const json = extractJson(text);
        const drafts = [];
        let parsedOk = false;
        if (json && typeof json === "object" && Array.isArray(json.memories)) {
            parsedOk = true;
            for (const item of json.memories) {
                if (!item || typeof item !== "object")
                    continue;
                const raw = item;
                const kind = raw.kind;
                const content = typeof raw.content === "string" ? raw.content.trim() : "";
                const importance = typeof raw.importance === "number" ? Math.round(raw.importance) : 5;
                if (!KINDS.has(kind))
                    continue;
                if (content.length < 2 || content.length > 500)
                    continue;
                if (SENSITIVE_RE.test(content))
                    continue;
                drafts.push({ kind, content, importance: Math.max(1, Math.min(10, importance)) });
            }
        }
        // 兜底：仅当 JSON 解析失败（非"合法空结果"）且文本非空时，把原文摘要记为低重要度事件
        if (drafts.length === 0 && !parsedOk && this.settings.fallbackOnBadJson && text.trim()) {
            const summary = summarize(sourceSummary, 200);
            if (summary) {
                drafts.push({ kind: "event", content: `[自动摘要] ${summary}`, importance: 1 });
            }
        }
        return drafts;
    }
    /**
     * 同一条经验是否已在本会话所属范围内存在。
     *
     * 必须按 scope 比对：内容相同但范围不同**不是重复**——它表示该经验在另一个项目里
     * 也被观察到了，丢弃它等于抹掉"这里也成立"这一事实（L4 范围守卫的承诺是
     * 跨范围降权、绝不丢弃）。召回期按内容折叠，所以范围副本不会重复占用注入槽位。
     * 候选必须用 OR 语义取：重复记忆的措辞几乎总是不一样的
     * （"改动"/"任何改动"/"对代码的改动"），AND 检索只会命中它自己，
     * 于是候选为空、相似度从未被计算、重复被静默写入。
     */
    /**
     * 取同 scope 下与草稿词面相近的既有记忆。
     *
     * 检索用 OR 语义：重复记忆的措辞几乎总是不同，AND 只会命中草稿自己
     * （实测候选 0 → 相似度永远不会被计算）。这里同时服务于两件事：
     * 明显的重复（> SIMILARITY_THRESHOLD）和需要仲裁的灰度区，因此只取一次。
     */
    candidatesFor(draft, scope) {
        const hits = this.store.searchMemories(draft.content, { limit: 5, matchAny: true });
        return hits.filter((hit) => scopeCovers(hit.scope ?? "", scope));
    }
    scoredCandidatesFor(draft, scope, draftTokens = tokensOf(draft.content)) {
        return this.candidatesFor(draft, scope).map((hit) => ({
            hit,
            sim: similarityOfTokens(draftTokens, tokensOf(hit.content)),
        }));
    }
    isDuplicate(draft, scope) {
        return this.scoredCandidatesFor(draft, scope).some((c) => c.sim > SIMILARITY_THRESHOLD);
    }
    /** 灰度区候选：相似但不足以判定为重复，交给 LLM 决定合并还是共存 */
    grayZoneFor(draft, scope) {
        return this.scoredCandidatesFor(draft, scope)
            .filter((c) => c.sim > GRAY_ZONE_FLOOR)
            .sort((a, b) => b.sim - a.sim)
            .slice(0, 3)
            .map((c) => c.hit);
    }
    /**
     * 让 LLM 仲裁一条落在灰度区的草稿。返回 {action, target, content}。
     *
     * 任何失败（超时、坏 JSON、字段非法）一律退化为 keep：仲裁只是优化，
     * 不能让它的失败导致记忆丢失。
     */
    async arbitrate(draft, near, sessionId, signal) {
        return arbitrateDraft((args) => this.callLlm(args), draft, near, sessionId, signal);
    }
}
/**
 * 单次灰度区仲裁（纯逻辑，LLM 通过 `callLlm` 注入）。
 *
 * 导出是为了让积压清理（compact.js）复用**同一份提示与同一套失败降级**。
 * 两处各写一份契约，迟早会有一处变得更宽松并悄悄丢掉记忆——
 * 而"失败一律降级为 keep"正是这里唯一不能分叉的部分。
 */
export async function arbitrateDraft(callLlm, draft, near, sessionId, signal) {
    const list = near.map((m, i) => `${i + 1}. [${m.kind}] ${m.content}`).join("\n");
    const user = `【待写入的新记忆】\n[${draft.kind}] ${draft.content}\n\n【已有记忆】\n${list}`;
    let text;
    try {
        text = await callLlm({ system: ARBITER_SYSTEM_PROMPT, user, sessionId, signal });
    }
    catch {
        // `failed` 让调用方能区分"模型判定 keep"与"根本没问成"。两者都返回 keep 是对的
        // （失败不得阻断写入），但把它们当成同一个数字统计，等于承认观察不到故障——
        // 一次全部失败的运行会看起来与"模型全部拒绝"一模一样。
        return { action: "keep", failed: true };
    }
    try {
        const json = extractJson(text);
        const action = json && typeof json === "object" ? json.action : "";
        const content = json && typeof json === "object" && typeof json.content === "string" ? json.content.trim() : "";
        const target = json && typeof json === "object" && typeof json.target === "number" ? Math.round(json.target) : 0;
        if (action === "skip")
            return { action: "skip" };
        if (action === "merge" && content.length >= 2 && target >= 1 && target <= near.length)
            return { action: "merge", target, content };
        if (action === "keep")
            return { action: "keep" }; // 明确的拒绝，是判定而非故障
        // 既不是 keep 也不是可用的 merge/skip：回复存在但无法使用，按故障计数。
        return { action: "keep", failed: true };
    }
    catch {
        return { action: "keep", failed: true };
    }
}
const KINDS = new Set(["fact", "preference", "event", "instruction"]);
/** 两次 pump 的最小间隔：DSH 会在多处 flush 检查点触发回调，避免 LLM 调用风暴 */
const MIN_PUMP_INTERVAL_MS = 30_000;
/**
 * 渲染 LLM 输入：角色标注 + 头尾截断。
 *
 * 工具动作与失败事实必须一并渲染——它们承载"AI 实际做了什么、结果如何"，
 * 而纯执行回合的 text 为空；只渲染 text 会让提取器看不到关键经验。
 */
function renderPrompt(slices, maxChars) {
    const parts = slices.map((s) => {
        const role = s.type === "user" ? "用户" : s.type === "assistant" ? "AI" : "工具结果";
        const lines = [`${role}：${s.text}`];
        if (s.toolCalls?.length)
            lines.push(`（调用工具：${s.toolCalls.map((c) => `${c.name} ${clip(c.args, 300)}`).join("；")}）`);
        if (s.error)
            lines.push(`（工具失败：${s.error.name}/${s.error.code}）`);
        return lines.join("\n");
    });
    const joined = parts.join("\n");
    if (joined.length <= maxChars)
        return joined;
    const head = Math.floor(maxChars * 0.6);
    const tail = maxChars - head;
    return joined.slice(0, head) + "\n…[中间省略]…\n" + joined.slice(-tail);
}
/** 单行化并截断（工具参数常为长 JSON，避免挤占提取预算） */
function clip(text, max) {
    const flat = String(text).replace(/\s+/g, " ").trim();
    return flat.length <= max ? flat : `${flat.slice(0, max)}…`;
}
/** 从模型文本中尽量提取 JSON（容忍代码块包裹/前后杂讯） */
function extractJson(text) {
    const trimmed = text.trim();
    const fenced = trimmed.match(/```(?:json)?[^\S\n]*\n?([\s\S]*?)```/);
    const candidate = (fenced ? fenced[1] : trimmed).trim();
    try {
        return JSON.parse(candidate);
    }
    catch {
        /* 继续尝试 */
    }
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start >= 0 && end > start) {
        try {
            return JSON.parse(candidate.slice(start, end + 1));
        }
        catch {
            return null;
        }
    }
    return null;
}
function summarize(text, max) {
    const flat = text.replace(/\s+/g, " ").trim();
    return flat.length > max ? flat.slice(0, max) + "…" : flat;
}
//# sourceMappingURL=extract.js.map