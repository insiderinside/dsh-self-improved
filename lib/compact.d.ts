import type { MemoryStore, MemoryRecord } from "./storage.js";
/** Similarity above which two active memories are candidates for backlog compaction. */
export declare const BACKLOG_CANDIDATE_THRESHOLD = 0.45;
/** One arbitration outcome, as returned by `arbitrateDraft`. */
export interface ArbiterVerdict {
    action: "skip" | "keep" | "merge";
    target?: number;
    content?: string;
    /** True when no usable verdict was obtained (call failed or reply unusable). */
    failed?: boolean;
}
/** Per-cluster outcome, for reviewing what a run did. */
export interface CompactDetail {
    action: "candidate" | "kept" | "merged" | "adopted" | "error";
    size: number;
    content?: string;
    preview?: string;
    /** Ids retired by this cluster. */
    ids?: string[];
    /** Raw arbiter verdicts, so a decline is distinguishable from a failure. */
    verdicts?: string[];
}
export interface CompactReport {
    clusters: number;
    /** Clusters that collapsed to one row (adopted or merged). */
    merged: number;
    /** Collapsed clusters that needed a new row; the rest reused the better wording. */
    written: number;
    kept: number;
    retired: number;
    calls: number;
    /** Arbiter calls that failed outright, never counted as declines. */
    errors: number;
    dryRun: boolean;
    details: CompactDetail[];
}
export interface CompactOptions {
    dryRun?: boolean;
    maxMerges?: number;
    maxCalls?: number;
    threshold?: number;
    /** Per-call timeout, used when `signal` is absent. Defaults to 60s. */
    timeoutMs?: number;
    signal?: AbortSignal;
}
/**
 * Merges near-duplicate memories that already exist in the store.
 *
 * Extraction-time deduplication only ever sees a new draft, so duplicates that
 * accumulated before it existed are unreachable by it. This clusters active
 * memories within one scope and collapses each cluster through the same arbiter
 * contract M12 uses, never dropping a row whose wording carries a condition the
 * other lacks.
 */
/**
 * Decides what the 15-minute maintenance round does about the duplicate backlog.
 *
 * Turning automatic merging off is not the same as doing nothing: the cluster scan makes
 * no model call (`run({dryRun:true})` returns right after the scan) and measures around
 * 46 ms, so scanning every round is affordable. That keeps the backlog size visible and
 * turns "should I enable merging" into a decision made from a number.
 *
 * The scan used to run only when the round had extracted something, which meant a backlog
 * left behind while the plugin was off was never noticed. Once the scan became cheap, that
 * guard bought nothing and hid that case.
 *
 * @param schedule - The `evolve.compactSchedule` config.
 * @returns `{dryRun, maxMerges}`: scan-only, and the per-round merge cap.
 */
export declare function planScheduledCompaction(schedule: {
    maxMergesPerRun?: number;
} | null | undefined): {
    dryRun: boolean;
    maxMerges: number;
};
export declare class BacklogCompactor {
    private readonly store;
    private readonly callLlm;
    constructor(store: MemoryStore, callLlm: unknown);
    /** Active memories grouped as same-scope near-duplicates, largest cluster first. */
    clusters(threshold?: number): MemoryRecord[][];
    /** @returns Counts plus the per-cluster outcome; `dryRun` never calls the model. */
    run(options?: CompactOptions): Promise<CompactReport>;
}
