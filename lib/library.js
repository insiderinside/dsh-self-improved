/**
 * Experience library — the part of `google-research/harness2` (`core/library.py`) that
 * carries over to DSH.
 *
 * The problem it solves: the L4 ledger records *claims* ("this edit helped, on this
 * component"), but a claim without the configuration that produced it is not reproducible.
 * A later task reads the lesson, applies it to a harness that has since drifted, and gets a
 * different result than the one the lesson was learned on.
 *
 * Harness² keeps the whole adopted tree per entry instead of a prose summary:
 *
 *   <root>/<domain>/INDEX.md
 *   <root>/<domain>/entries/<task>/harness/<rel>      the full adopted tree
 *   <root>/<domain>/entries/<task>/EXPERIENCE.md       why adopted + the lesson
 *
 * Two rules are load-bearing and are enforced here, not documented and hoped for:
 *   1. A path may not escape the entry directory. `tree.py::normalize_rel` rejects `..`;
 *      we do the same before any join, because a hand-edited store must not be able to
 *      write outside its own entry.
 *   2. An entry is only stored when it has a complete experience (`cue`, `lesson`,
 *      `evidence`). A tree with no transferable lesson is a snapshot, not knowledge, and
 *      filing it would make every later lookup slower for no gain.
 *
 * Scope: DSH has one agent per session and no benchmark grader, so the per-run/per-mode
 * roots collapse to one `<storageRoot>/library/<domain>/`. Retrieval is by construction:
 * a domain directory only ever holds entries from that same domain.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** Files we will never write into an entry: they are the library's own bookkeeping. */
const RESERVED = new Set(["INDEX.md", "EXPERIENCE.md"]);

/**
 * Normalise a relative path and reject escapes.
 * Mirrors `tree.normalize_rel`: absolute paths, `..`, and empty results are refused.
 *
 * @returns the cleaned relative path, or `undefined` when the path is not allowed.
 */
export function normalizeRel(rel) {
    const raw = String(rel ?? "").trim().replace(/\\/g, "/");
    if (!raw)
        return undefined;
    if (raw.startsWith("/") || /^[A-Za-z]:/.test(raw))
        return undefined;
    const parts = raw.split("/").filter((p) => p && p !== ".");
    if (parts.length === 0 || parts.includes(".."))
        return undefined;
    const clean = parts.join("/");
    if (RESERVED.has(clean))
        return undefined;
    return clean;
}

/** One directory name for a domain; separators collapse so a domain never becomes a path. */
export function domainDir(domain) {
    return String(domain ?? "").trim().replace(/\s*[/\\]\s*/g, "__") || "unknown";
}

/** Task ids may contain slashes; they become a single directory name. */
export function taskSlug(taskId) {
    return String(taskId ?? "").trim().replace(/[/\\]/g, "__") || "task";
}

/** A complete experience is what makes an entry knowledge rather than a snapshot. */
export function hasExperience(experience) {
    if (!experience || typeof experience !== "object")
        return false;
    return ["cue", "lesson", "evidence"].every(
        (key) => typeof experience[key] === "string" && experience[key].trim() !== "",
    );
}

/** A one-line census of what is actually in this tree, for INDEX.md. */
export function inventory(tree) {
    const files = Object.keys(tree ?? {});
    const skills = files.filter((rel) => /\/SKILL\.md$/.test(rel)).length;
    const scripts = files.filter((rel) => /(^|\/)scripts\//.test(rel)).length;
    const plugins = files.filter((rel) => /\/client\.js$/.test(rel)).length;
    const chars = files.reduce((n, rel) => n + String(tree[rel] ?? "").length, 0);
    const bits = [];
    if (skills)
        bits.push(`${skills} skills`);
    if (scripts)
        bits.push(`${scripts} scripts`);
    if (plugins)
        bits.push(`${plugins} plugins`);
    if (bits.length === 0)
        bits.push(`${files.length} files`);
    bits.push(`${chars.toLocaleString()} chars`);
    return bits.join(", ");
}

export class ExperienceLibrary {
    /**
     * @param rootDir - `<storageRoot>/library`; every domain lives beneath it.
     * @param domain - the domain this instance reads and writes.
     */
    constructor(rootDir, domain) {
        this.root = String(rootDir ?? "");
        this.domain = String(domain ?? "").trim() || "unknown";
    }

    get dir() {
        return join(this.root, domainDir(this.domain));
    }

    get index() {
        return join(this.dir, "INDEX.md");
    }

    entryDir(taskId) {
        return join(this.dir, "entries", taskSlug(taskId));
    }

    exists() {
        return existsSync(this.index);
    }

    /** Entries on disk, sorted for a stable index. */
    entries() {
        const d = join(this.dir, "entries");
        if (!existsSync(d))
            return [];
        return readdirSync(d, { withFileTypes: true })
            .filter((e) => e.isDirectory())
            .map((e) => e.name)
            .sort();
    }

    /** Read back the full tree of one entry. Unreadable files are skipped, not thrown. */
    treeOf(taskId) {
        const base = join(this.entryDir(taskId), "harness");
        const out = {};
        if (!existsSync(base))
            return out;
        const walk = (dir, prefix) => {
            for (const entry of readdirSync(dir, { withFileTypes: true })) {
                const abs = join(dir, entry.name);
                const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
                if (entry.isDirectory()) {
                    walk(abs, rel);
                    continue;
                }
                try {
                    out[rel] = readFileSync(abs, "utf8");
                }
                catch {
                    // A file that vanished or is unreadable must not make the whole entry unreadable.
                }
            }
        };
        walk(base, "");
        return out;
    }

    /**
     * Store one adopted tree plus why it was adopted.
     *
     * @returns the entry directory, or `undefined` when the experience is incomplete.
     * @throws when any path in the tree escapes the entry (a store is not a place to
     *         discover a traversal bug by finding files elsewhere on disk).
     */
    add(taskId, tree, { why = "", experience = undefined } = {}) {
        if (!hasExperience(experience))
            return undefined;
        const clean = {};
        for (const [rel, content] of Object.entries(tree ?? {})) {
            const key = normalizeRel(rel);
            if (!key)
                throw new Error(`library: 路径不允许写入条目（可能越界）：${JSON.stringify(rel)}`);
            clean[key] = String(content ?? "");
        }
        if (Object.keys(clean).length === 0)
            return undefined;

        const d = this.entryDir(taskId);
        // Re-adding the same task replaces it: two copies of one task's harness would make
        // INDEX.md list the same lesson twice under different inventories.
        rmSync(join(d, "harness"), { recursive: true, force: true });
        for (const [rel, content] of Object.entries(clean)) {
            const abs = join(d, "harness", rel);
            mkdirSync(dirname(abs), { recursive: true });
            writeFileSync(abs, content, "utf8");
        }

        const lines = [`# ${taskId}`, "", `- components: ${inventory(clean)}`, ""];
        if (String(why).trim())
            lines.push("## Why this was chosen", String(why).trim(), "");
        lines.push("## Transferable lesson");
        for (const field of ["cue", "lesson", "evidence", "confidence"])
            if (experience[field])
                lines.push(`- **${field}**: ${String(experience[field]).trim()}`);
        lines.push("");
        writeFileSync(join(d, "EXPERIENCE.md"), lines.join("\n"), "utf8");

        this.rebuildIndex();
        return d;
    }

    /** Drop entries for these tasks and rebuild the index; unknown tasks are ignored. */
    forget(taskIds) {
        let removed = false;
        for (const task of taskIds ?? []) {
            const d = this.entryDir(task);
            if (existsSync(d)) {
                rmSync(d, { recursive: true, force: true });
                removed = true;
            }
        }
        if (removed)
            this.rebuildIndex();
        return removed;
    }

    /** Read one entry's EXPERIENCE.md fields without a full parse of the tree. */
    experienceOf(taskId) {
        const file = join(this.entryDir(taskId), "EXPERIENCE.md");
        if (!existsSync(file))
            return {};
        const out = {};
        for (const line of readFileSync(file, "utf8").split("\n")) {
            const m = /^-\s+\*\*(cue|lesson|evidence|confidence)\*\*:\s*(.*)$/.exec(line.trim());
            if (m)
                out[m[1]] = m[2].trim();
        }
        return out;
    }

    /** Regenerate INDEX.md from what is on disk — never from memory, so it cannot drift. */
    rebuildIndex() {
        const rows = [
            `# Library — ${this.domain}`,
            "",
            "Setiap entri adalah task sebelumnya di domain YANG SAMA, disimpan bersama pohon komponen utuhnya dan alasan ia dipilih. Baca indeks ini, lalu buka entri yang relevan dengan masalah di depanmu.",
            "",
        ];
        const names = this.entries();
        if (names.length === 0) {
            rows.push("_(kosong — ini task pertama di domain ini)_");
        }
        for (const name of names) {
            const exp = this.experienceOf(name);
            rows.push(`## \`entries/${name}/\``);
            rows.push(`- harness: \`entries/${name}/harness/\` — ${inventory(this.treeOf(name))}`);
            rows.push(`- why:     \`entries/${name}/EXPERIENCE.md\``);
            if (exp.cue)
                rows.push(`- cue:     ${exp.cue}`);
            rows.push("");
        }
        mkdirSync(this.dir, { recursive: true });
        writeFileSync(this.index, rows.join("\n"), "utf8");
        return this.index;
    }
}

/** Default library root for a store: `<storageRoot>/library`. */
export function defaultLibraryRoot(storeDir) {
    return join(String(storeDir ?? ""), "library");
}

/** Every domain that has an index, for `op=list`. */
export function listDomains(rootDir) {
    if (!existsSync(rootDir))
        return [];
    return readdirSync(rootDir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && existsSync(join(rootDir, e.name, "INDEX.md")))
        .map((e) => e.name)
        .sort();
}

/** True when the path exists and is a directory — used to refuse a file where a store goes. */
export function isDir(path) {
    try {
        return statSync(path).isDirectory();
    }
    catch {
        return false;
    }
}
