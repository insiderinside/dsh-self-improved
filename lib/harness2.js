/**
 * Harness² adoption layer — the parts of `google-research/harness2` that carry over to a
 * single DSH agent that has no benchmark grader.
 *
 * What Harness² does that this plugin did not:
 *   1. Names the editable surface explicitly (8 components) instead of "skills + memories".
 *   2. Grades each edit with an explicit verdict vocabulary
 *      (`helped | hurt | no observed effect | confounded`) and prefers `confounded`
 *      when a rollout cannot isolate one change.
 *   3. Writes at most ONE transferable lesson per task, keyed by a `cue` (the shape of the
 *      situation, not this task's facts), gated on evidence that is not confounded.
 *   4. Treats the adopted harness as a whole tree carried forward, not a prose summary.
 *
 * Deliberately NOT adopted: the fixed R=4k/P=3k rollout budget. That budget exists to make
 * benchmark runs comparable between model-harness configurations; a live coding Bot has no
 * denominator to compare against, so a fixed count would only burn tokens. We keep the
 * *accounting* of claims per task (`validateClaims`) and leave the count free.
 *
 * Apache-2.0 upstream (google-research/harness2, core/tree.py, core/library.py,
 * core/prompts.py). No upstream code is vendored: the semantics are re-expressed for DSH.
 */

/** The eight editable components, grouped by the runtime role Harness² gives them. */
export const SURFACE_COMPONENTS = Object.freeze({
    context: ["system-prompt", "guardrails", "memory", "skills"],
    interface: ["tool-guidance", "scripts"],
    orchestration: ["subagents"],
    middleware: ["plugins"],
});

export const COMPONENTS = Object.freeze(
    Object.values(SURFACE_COMPONENTS).flat(),
);

/** Harness² verdict vocabulary. `no observed effect` and `confounded` are first-class. */
export const VERDICTS = Object.freeze([
    "helped",
    "hurt",
    "no observed effect",
    "confounded",
]);

const DEFAULT_EDITS = Object.freeze({
    // `cue` alone is not enough: a lesson must name the component it concerns.
    "system-prompt": Object.freeze({ systemPrompt: true }),
    guardrails: Object.freeze({ instructions: true }),
    memory: Object.freeze({ memory: true }),
    skills: Object.freeze({ skill: true }),
    "tool-guidance": Object.freeze({ toolGuidance: true }),
    scripts: Object.freeze({ scripts: true }),
    subagents: Object.freeze({ subagents: true }),
    plugins: Object.freeze({ plugins: true }),
});

/**
 * Which DSH file kinds implement each component on THIS instance.
 *
 * DSH has no `hooks.json` and no `scripts/` directory, so `scripts` maps to a plugin's own
 * `scripts/` folder when one exists. An unknown component is rejected rather than guessed:
 * a lesson filed against a component that does not exist cannot be checked later.
 */
export function componentToKind(component) {
    const key = normalizeComponent(component);
    return key ? { ...DEFAULT_EDITS[key] } : undefined;
}

export function normalizeComponent(component) {
    const raw = String(component ?? "").trim().toLowerCase();
    if (!raw)
        return "";
    const spaced = raw.replace(/[_\s]+/g, "-");
    if (COMPONENTS.includes(spaced))
        return spaced;
    // Accept the eight natural-language names Harness² uses in prompts.
    const alias = {
        "system prompt": "system-prompt",
        "always-on": "system-prompt",
        "tool guidance": "tool-guidance",
        subagent: "subagents",
        plugin: "plugins",
        skill: "skills",
        script: "scripts",
        memory: "memory",
    };
    return alias[raw] ?? "";
}

/**
 * Validate the *claim* a lesson makes, the way `tree.validate` refuses a malformed tree.
 *
 * Returns `{ ok, errors }` — never throws, so a hand-written revision row stays readable.
 * The rule that matters: a lesson resting only on `confounded` rows is a guess, and
 * Harness² says to narrow it or decline it. We decline it.
 */
export function validateClaims(input = {}) {
    const errors = [];
    const component = normalizeComponent(input.component);
    // An empty claim is *absent*, not invalid: rows written before this vocabulary existed
    // carry no component, and refusing them would make the whole ledger unreadable.
    const declared = Boolean(
        String(input.component ?? "").trim() ||
        String(input.verdict ?? "").trim() ||
        String(input.cue ?? "").trim() ||
        String(input.lesson ?? "").trim(),
    );
    if (!declared)
        return { ok: true, component: "", errors, declared: false };

    if (!component)
        errors.push(`component 不认识：${JSON.stringify(input.component ?? "")}（应为 ${COMPONENTS.join(" / ")}）`);

    const verdict = String(input.verdict ?? "").trim().toLowerCase();
    if (verdict && !VERDICTS.includes(verdict))
        errors.push(`verdict 不认识：${verdict}（应为 ${VERDICTS.join(" / ")}）`);

    const lesson = String(input.lesson ?? "").trim();
    const cue = String(input.cue ?? "").trim();
    if (lesson && !cue)
        errors.push("lesson 没有 cue：没有 cue 的经验永远不会在别的场合触发");
    if (cue && !lesson)
        errors.push("cue 没有 lesson：能识别场合但说不出要做什么，等于没学到");

    // Adopting a change never establishes that it helped. A lesson therefore needs at least
    // one row whose verdict is an observation, not a guess.
    if (verdict === "confounded" && String(input.source ?? "") === "lesson")
        errors.push("verdict=confounded 的行不能承载一条 lesson：它没有隔离出任何一个改动");

    return { ok: errors.length === 0, component, errors };
}

/**
 * Grade an edit row the way Harness² grades `# WHAT EACH EDIT DID` rows.
 *
 * `confounded` is *preferred* over a guess whenever several components changed at once or a
 * single rollout is all the evidence there is. That preference is the whole point: an
 * invented attribution poisons every later lesson.
 */
export function gradeEdit({ componentsChanged = 0, observations = 0, improved = false, regressed = false } = {}) {
    const n = Number(componentsChanged) || 0;
    const obs = Number(observations) || 0;
    if (n > 1 || obs < 2)
        return "confounded";
    if (regressed)
        return "hurt";
    if (improved)
        return "helped";
    return "no observed effect";
}

/** How many edits this task made, per component — the "diff every candidate" census. */
export function diffSummary(before = {}, after = {}) {
    const keys = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})]);
    const added = [];
    const removed = [];
    const modified = [];
    for (const key of keys) {
        const b = before?.[key];
        const a = after?.[key];
        if (b === undefined && a !== undefined)
            added.push(key);
        else if (b !== undefined && a === undefined)
            removed.push(key);
        else if (JSON.stringify(b) !== JSON.stringify(a))
            modified.push(key);
    }
    return {
        added: added.sort(),
        removed: removed.sort(),
        modified: modified.sort(),
        // Harness² treats "nothing changed" as keeping the base harness, not as a failure.
        unchanged: added.length + removed.length + modified.length === 0,
    };
}

/**
 * Format the one durable lesson, mirroring Harness²'s `<experience>` block. Kept as text so
 * it can live in the existing `validation_scope`/`uncertainty` columns without a migration
 * of its own — the ledger already has somewhere to put a claim; it lacked the vocabulary.
 */
export function formatExperience({ cue, lesson, evidence, confidence }) {
    const lines = [];
    if (cue)
        lines.push(`cue: ${cue}`);
    if (lesson)
        lines.push(`lesson: ${lesson}`);
    if (evidence)
        lines.push(`evidence: ${evidence}`);
    if (confidence)
        lines.push(`confidence: ${confidence}`);
    return lines.join("\n");
}

export function parseExperience(text) {
    const out = {};
    for (const line of String(text ?? "").split("\n")) {
        const m = /^(cue|lesson|evidence|confidence)\s*:\s*(.*)$/i.exec(line.trim());
        if (m)
            out[m[1].toLowerCase()] = m[2].trim();
    }
    return out;
}
