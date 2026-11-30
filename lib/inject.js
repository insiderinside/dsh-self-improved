import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { renderRecallBlock } from "./recall.js";
import { ExperienceLibrary, listDomains } from "./library.js";

/**
 * Render the experience-library surface for this turn.
 *
 * Why this is injected at all: Harness² hands the improver the domain library as context
 * *by construction* — it is in `library_dir`, not something the agent must remember to ask
 * for. Without this block the library is write-only in practice: a lesson is stored, then
 * nobody reads it, and the store costs tokens without paying any back.
 *
 * It lists cues, not file contents. The tree stays one `op=show` away, so the block stays
 * small while the thing that makes an entry recognisable (the cue) is always visible.
 *
 * Returns "" when nothing is worth saying: an empty library must not spend context chars.
 */
export function renderLibraryBlock(controller) {
    const config = controller.library;
    if (!config || !config.enabled || !controller.libraryRoot)
        return "";
    let domains;
    try {
        domains = listDomains(controller.libraryRoot);
    }
    catch {
        return "";
    }
    if (domains.length === 0)
        return "";
    const lines = ["## 经验库（Harness² library）", ""];
    let shownEntries = 0;
    for (const name of domains.slice(0, config.maxDomains)) {
        const lib = new ExperienceLibrary(controller.libraryRoot, name);
        const entries = lib.entries().slice(0, config.maxEntries);
        if (entries.length === 0)
            continue;
        lines.push(`**${name}**`);
        for (const entry of entries) {
            const exp = lib.experienceOf(entry);
            const cue = exp.cue ? ` — ${exp.cue}` : "";
            lines.push(`- \`${entry}\`${cue}`);
            shownEntries += 1;
        }
        lines.push("");
    }
    if (shownEntries === 0)
        return "";
    lines.push("Pakai `memory_library op=index`/`op=show` untuk mengambil pohon utuh entri yang relevan; jangan mengarang isi konfigurasi dari cue saja.");
    const block = lines.join("\n");
    if (block.length > config.maxChars)
        return block.slice(0, config.maxChars) + "\n…（已截断）";
    return block;
}

export function installRecallInjection(ctx, recall, controller) {
    // 最近注入过的用户消息（文本 hash → 注入文本），避免同一步/重复消息反复注入
    const injectedCache = new Map();
    const CACHE_MAX = 128;
    ctx.on("agent/pre-step", 
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async (payload, next) => {
        const decision = await next();
        if (decision.kind === "reject" || payload.signal?.aborted)
            return decision;
        if (!controller.enabled())
            return decision;
        // 仅回合第一步注入
        if (payload.step !== 1)
            return decision;
        // 取本次待处理消息中的最后一条 user 消息作为检索查询
        const query = lastUserText(decision.messages);
        if (controller.debug)
            console.log("[dsh-self-improved] pre-step query:", JSON.stringify(query.slice(0, 80)), "step:", payload.step);
        if (!query)
            return decision;
        const cacheKey = hashText(query);
        if (injectedCache.has(cacheKey))
            return decision;
        // L4：带上当前会话的工作目录，跨项目经验降权（详见 recall.scopeRank）；
        // 同一个值同时用于渲染来源标注，避免"降权但不说明"——降权挡不住误用。
        const scope = payload.agent?.session?.header?.cwd;
        const hits = await recall.search(query, {
            maxResults: controller.maxHits,
            scope,
        });
        if (controller.debug)
            console.log("[dsh-self-improved] recall hits:", hits.length, hits.map((h) => h.kind).join(","));
        let block = renderRecallBlock(hits, controller.maxHits, scope);
        if (controller.maxChars && block.length > controller.maxChars) {
            block = block.slice(0, controller.maxChars) + "\n…（已截断）";
        }
        // 经验库同理，但用独立的去重键：同一个 query 在不同会话里该看到的 domain
        // 可能不同，共用 recall 的 cache 会让后来的会话继承别人的"已注入过"。
        let libBlock = "";
        const libKey = `lib:${cacheKey}`;
        if (!injectedCache.has(libKey))
            libBlock = renderLibraryBlock(controller);
        else
            libBlock = "";
        if (libBlock) {
            // 两块都在时按总上限截断经验库，不能让它把召回记忆挤出预算。
            const room = controller.maxChars ? Math.max(200, controller.maxChars - block.length) : Number.POSITIVE_INFINITY;
            if (libBlock.length > room)
                libBlock = libBlock.slice(0, room) + "\n…（已截断）";
            block = block ? `${block}\n\n${libBlock}` : libBlock;
        }
        if (!block)
            return decision;
        // 缓存并注入
        if (injectedCache.size >= CACHE_MAX)
            injectedCache.clear();
        injectedCache.set(cacheKey, block);
        if (libBlock)
            injectedCache.set(libKey, libBlock);
        return {
            kind: "enter",
            messages: [
                ...decision.messages,
                createUserMessage({
                    content: [{ type: "text", text: block }],
                    source: {
                        kind: "plugin:dsh-self-improved",
                        form: "snapshot",
                        sections: [{ name: "memory-recall", text: block }],
                    },
                }),
            ],
        };
    }, { prepend: true });
}
/** 从待处理消息中取最后一条"真实用户消息"的文本（用于检索；跳过插件注入/快照类 user 消息） */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function lastUserText(messages) {
    if (!Array.isArray(messages))
        return "";
    for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i];
        if (!msg || msg.role !== "user")
            continue;
        const src = msg.source;
        // 跳过系统/插件注入的 user 消息（运行时上下文、AGENTS.md 指令、技能目录、召回快照等）
        if (src) {
            const form = src.form;
            const kind = src.kind;
            if (kind === "plugin" ||
                kind === "agent-instructions" ||
                kind === "skill-catalog" ||
                kind === "skill-invocation" ||
                form === "snapshot") {
                continue;
            }
        }
        const content = msg.content;
        if (Array.isArray(content)) {
            const texts = content
                .filter((b) => b && b.type === "text" && typeof b.text === "string")
                .map((b) => b.text);
            if (texts.length > 0)
                return texts.join("\n");
        }
        if (typeof content === "string")
            return content;
    }
    return "";
}
function hashText(text) {
    let hash = 0;
    for (let i = 0; i < text.length; i++) {
        hash = (hash * 31 + text.charCodeAt(i)) | 0;
    }
    return String(hash);
}
//# sourceMappingURL=inject.js.map