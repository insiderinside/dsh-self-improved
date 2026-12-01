const MAX_SESSIONS = 256;
const MAX_CALL_NAMES_PER_SESSION = 500;
function setBounded(map, key, value, max) {
    if (map.has(key)) {
        map.delete(key);
    }
    else if (map.size >= max) {
        const oldest = map.keys().next().value;
        if (oldest !== undefined)
            map.delete(oldest);
    }
    map.set(key, value);
}
/**
 * 安装捕获监听器。
 * @param onCaptured 落盘并标记队列后调用；若返回 Promise 且被 await，会阻塞 flush（headless 收尾用）
 */
export function installCapture(ctx, store, controller, onCaptured) {
    // 每会话已写到的最大 seq（进程内游标；权威防重由 DSH 事件 seq 保证）。
    // 初值 -1 而非 0：过滤条件是 `seq > floor`，用 0 会把 seq 为 0 的首个事件永久丢弃。
    const lastWritten = new Map();
    const callNamesBySession = new Map();
    ctx.on("session/flush", async (session) => {
        if (!controller.enabled())
            return;
        const floor = lastWritten.get(session.id) ?? -1;
        const records = [];
        // callId → 工具名。tool/call 事件先于其 tool/result 出现，因此顺序扫描即可关联；
        // 跨 flush 保留，避免结果与调用落在不同批次时丢失归因。
        const callNames = callNamesBySession.get(session.id) ?? new Map();
        setBounded(callNamesBySession, session.id, callNames, MAX_SESSIONS);
        for (const event of sessionEvents(session)) {
            if (event.seq <= floor)
                continue;
            if (event.type === "tool/call") {
                rememberCall(callNames, event);
                continue;
            }
            const slice = toSlice(session.id, event);
            if (!slice)
                continue;
            if (slice.type === "tool") {
                const id = callIdOf(event);
                const toolName = id ? callNames.get(id) : undefined;
                if (toolName) {
                    slice.toolName = toolName;
                    callNames.delete(id);
                }
            }
            records.push(slice);
        }
        if (records.length > 0) {
            store.appendConversationSlice(session.id, records);
            const maxSeq = records[records.length - 1].seq;
            // L4：记录学习发生的工作目录（有效性范围）。DSH 在会话 header 上提供
            // 已校验的绝对路径；提取可能延后到重启之后，因此随队列一起持久化。
            store.markPending(session.id, maxSeq, sessionScope(session));
            setBounded(lastWritten, session.id, maxSeq, MAX_SESSIONS);
        }
        if (onCaptured) {
            const result = onCaptured();
            if (result instanceof Promise)
                await result;
        }
    });
}
/**
 * 会话的完整事件快照。0.1.5 运行时删掉了 `session.events`
 * （仅剩 eventAt / snapshotEvents / ownEvents），0.1.0 只有 `events`。
 */
function sessionEvents(session) {
    const events = typeof session?.snapshotEvents === "function" ? session.snapshotEvents() : session?.events;
    return Array.isArray(events) ? events : [];
}
/**
 * 会话的工作目录（L4 的有效性范围）。
 *
 * DSH 把已校验的绝对路径放在 `session.header.cwd`（SessionHeader）；
 * 缺失时返回空串，表示"未限定范围"——此时不做跨范围降权。
 */
function sessionScope(session) {
    const cwd = session?.header?.cwd;
    return typeof cwd === "string" ? cwd : "";
}
const MAX_SLICE_TEXT = 4000;
const MAX_TOOL_ARGS = 1000;

function clipSliceText(text, max = MAX_SLICE_TEXT) {
    if (text.length <= max)
        return text;
    const head = Math.floor(max * 0.625);
    const tail = max - head - 16;
    return text.slice(0, head) + "\n…[truncated]…\n" + text.slice(-Math.max(0, tail));
}

/** 把会话事件转成切片记录；非文本事件（如 turn/start）返回 null */
function toSlice(sessionId, event) {
    const ts = typeof event.time === "number" ? event.time : Date.now();
    const data = event.data;
    // turn/step 在 DSH 事件里始终存在（tool/result: 435/435），是 L4 把失败归属到
    // 具体一步的依据；此前未落盘，导致只能做会话级归因（全部记忆同分）
    const pos = positionOf(event);
    switch (event.type) {
        case "user/message": {
            const text = clipSliceText(textOfContent(data?.content));
            return text ? { type: "user", seq: event.seq, ts, text, sessionId, ...pos } : null;
        }
        case "assistant/message": {
            const message = (data?.message ?? data);
            const text = clipSliceText(textOfContent(message?.content));
            const calls = toolCallsOf(message);
            // 只有工具调用、没有旁白的回合（纯执行）也必须留下动作证据
            if (!text && calls.length === 0)
                return null;
            return { type: "assistant", seq: event.seq, ts, text, sessionId, ...pos, ...(calls.length > 0 ? { toolCalls: calls } : {}) };
        }
        case "tool/result": {
            const message = data?.message;
            const text = clipSliceText(textOfContent(message?.content));
            if (!text)
                return null;
            // error 是 DSH 给出的结构化失败事实（name/code），比自然语言更可靠；
            // toolName 由紧随其后的 tool/call 事件按 callId 解析（见 resolveToolNames）
            return { type: "tool", seq: event.seq, ts, text, sessionId, ...pos, ...(data?.error ? { error: data.error } : {}) };
        }
        default:
            return null;
    }
}
/** 事件的 turn/step 位置（DSH 事件流里存在则带上，供 L4 归因） */
function positionOf(event) {
    const data = event.data;
    const turn = typeof data?.turn === "number" ? data.turn : undefined;
    const step = typeof data?.step === "number" ? data.step : undefined;
    return {
        ...(turn === undefined ? {} : { turn }),
        ...(step === undefined ? {} : { step }),
    };
}
/**
 * 把 tool/call 事件里的工具名补到相邻的 tool/result 切片上。
 *
 * DSH 的 tool/result 只带 `message.source.callId`（ToolMessageSource 无 name 字段），
 * 工具名在独立的 tool/call 事件里。没有这层关联，失败就无法归因到具体工具，
 * L4 只能停留在"这个会话失败了"。
 */
function rememberCall(callNames, event) {
    const { callId, name } = event.data ?? {};
    if (typeof callId === "string" && typeof name === "string")
        setBounded(callNames, callId, name, MAX_CALL_NAMES_PER_SESSION);
}
/** tool/result 事件里的 callId（挂在 message.source 上） */
function callIdOf(event) {
    const id = event.data?.message?.source?.callId;
    return typeof id === "string" ? id : undefined;
}
/**
 * 从 LLM 消息 content（块数组或字符串）中提取纯文本。
 *
 * DSH 的 tool/result 文本不是顶层 block.text，而是嵌在 `block.content[]` 里
 * （ToolResultBlock.content 是 ContentBlock[]），因此必须递归取文本；
 * 旧实现只看 block.text，导致所有工具结果被静默丢弃。
 *
 * tool-call 块不贡献 text：它的 `arguments` 是动作而非叙述，由 toolCallsOf 单独提取，
 * 否则会与 assistant 的旁白混在一起，无法分辨"说了什么"和"做了什么"。
 */
function textOfContent(content) {
    if (typeof content === "string")
        return content.trim();
    if (!Array.isArray(content))
        return "";
    return textOfBlocks(content).join("\n").trim();
}
/** 递归提取 ContentBlock 数组中的文本（工具结果可能嵌套） */
function textOfBlocks(blocks) {
    const parts = [];
    for (const b of blocks) {
        if (typeof b === "string") {
            parts.push(b);
            continue;
        }
        if (!b || typeof b !== "object")
            continue;
        if (typeof b.text === "string")
            parts.push(b.text);
        else if (Array.isArray(b.content))
            parts.push(...textOfBlocks(b.content));
    }
    return parts;
}
/** 提取 assistant 消息里发起的 tool-call（工具名 + 原始参数 JSON），供 L4 动作证据使用 */
function toolCallsOf(message) {
    const calls = [];
    for (const block of Array.isArray(message?.content) ? message.content : []) {
        if (block?.type === "tool-call" && typeof block.name === "string") {
            const rawArgs = typeof block.arguments === "string" ? block.arguments : "";
            const args = rawArgs.length > MAX_TOOL_ARGS ? rawArgs.slice(0, MAX_TOOL_ARGS) + "…" : rawArgs;
            calls.push({ name: block.name, args });
        }
    }
    return calls;
}
//# sourceMappingURL=capture.js.map