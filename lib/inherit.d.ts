/**
 * L5 recursive inheritance: a verifiable manifest of the improvement state.
 *
 * See `lib/inherit.js` for the contract. Three properties distinguish inheritance from a
 * backup: the revision ledger travels with the knowledge (including reverted entries, so
 * a successor does not re-propose changes that already failed), the lineage is a digest
 * chain rather than an assertion, and the artifact is tamper-evident.
 */

/** Identifies a manifest as an inheritance artifact of this plugin. */
export declare const MANIFEST_KIND: string;
/** Manifest layout version; bump only on a breaking field change. */
export declare const MANIFEST_VERSION: number;
/** Marks a skill directory as written by this plugin rather than by the user. */
export declare const SKILL_OWNER_FILE: string;
/** Where an inherited memory records where it came from. */
export declare const INHERIT_SOURCE_PREFIX: string;

/** One memory as it travels in a manifest. Provenance is carried so evidence links survive. */
export interface ManifestMemory {
    kind: string;
    content: string;
    importance: number;
    scope: string;
    score: number;
    trials: number;
    evidenceFrom: number;
    evidenceTo: number;
}

/** One ledger entry as it travels in a manifest. `status` is preserved, including `reverted`. */
export interface ManifestRevision {
    id: string;
    title: string;
    summary: string;
    motivation: string;
    evidenceIds: string[];
    gate: string;
    gateRef: string;
    gateResult: string;
    validationScope: string;
    uncertainty: string;
    cost: string;
    effectMetric: string;
    effectBefore: number | null;
    effectAfter: number | null;
    status: string;
    createdAt: number;
}

/** A skill written by this plugin, identified by its ownership marker. */
export interface ManifestSkill {
    name: string;
    text: string;
}

/** Retention gate identity: which frozen task set retained the state being inherited. */
export interface ManifestGate {
    name: string;
    ref: string;
    tasks: number;
    result: string;
}

/** Capability flags derived from what the store actually holds, not from self-assessment. */
export interface ManifestCapabilities {
    provenance: boolean;
    scope: boolean;
    dedup: boolean;
    revisionLedger: boolean;
}

/** The complete inheritance artifact. */
export interface InheritanceManifest {
    kind: string;
    version: number;
    /** Position in the lineage chain: `parent.generation + 1`, or 1 for a chain's start. */
    generation: number;
    createdAt: number;
    /** Digest of the manifest this one succeeds in the same store. */
    parent: string | null;
    /** Digest of a manifest whose state was incorporated from another instance. */
    adoptedFrom: string | null;
    plugin: { name: string; version: string };
    gate: ManifestGate;
    capabilities: ManifestCapabilities;
    revisions: ManifestRevision[];
    memories: ManifestMemory[];
    skills: ManifestSkill[];
    counts: { memories: number; revisions: number; skills: number; redacted: number };
    /** `sha256:<hex>` over every other field. */
    digest: string;
}

/** Result of re-deriving a manifest's digest. */
export interface DigestCheck {
    ok: boolean;
    expected?: string;
    actual: string;
}

/** What adoption would change, computed without writing. */
export interface AdoptionPlan {
    memories: ManifestMemory[];
    skipped: Array<{ content: string; of: string; reason: string }>;
    revisions: ManifestRevision[];
    skills: ManifestSkill[];
    conflicts: Array<{ name: string; reason: string }>;
}

/**
 * Computes a manifest's content digest.
 *
 * @param manifest - Manifest without a `digest` field, or with a stale one.
 * @returns `sha256:<hex>`.
 */
export declare function digestManifest(manifest: Omit<InheritanceManifest, 'digest'> & { digest?: string }): string;
/**
 * Recomputes the digest and compares it with the stored one.
 *
 * @returns `{ ok, expected, actual }`.
 */
export declare function verifyManifest(manifest: InheritanceManifest): DigestCheck;
/**
 * Lists the skills this plugin wrote.
 *
 * Ownership comes from the marker file, not from the name prefix: the skills directory
 * holds mostly the user's own SOPs, and both kinds use the same prefix.
 *
 * @param skillsRoot - Directory holding synthesized skills.
 */
export declare function readOwnedSkills(skillsRoot: string): ManifestSkill[];
/**
 * Builds the inheritance manifest from a store's current state.
 *
 * @param store - Source store.
 * @param options.pluginVersion - Version recorded in the manifest.
 * @param options.skillsRoot - Directory holding synthesized skills.
 * @param options.gate - Gate identity.
 * @param options.previous - Manifest this one succeeds, used for `parent` and `generation`.
 * @param options.adoptedFrom - Digest of a manifest whose state was incorporated.
 */
export declare function buildManifest(store: unknown, options?: {
    pluginVersion?: string;
    skillsRoot?: string;
    gate?: Partial<ManifestGate>;
    previous?: InheritanceManifest | undefined;
    adoptedFrom?: string | null;
}): InheritanceManifest;
/**
 * Parses manifest text.
 *
 * @throws when the text is not JSON, is not an inheritance manifest, or fails its own
 *   digest check; a tampered manifest is refused rather than partially applied.
 */
export declare function parseManifest(text: string): InheritanceManifest;
/** Reads and parses a manifest, returning `undefined` when the file does not exist. */
export declare function readManifest(path: string): InheritanceManifest | undefined;
/** Writes a manifest as pretty JSON, creating the parent directory. */
export declare function writeManifest(manifest: InheritanceManifest, path: string): string;
/**
 * Computes what adoption would change, without writing anything.
 *
 * @param options.threshold - Similarity above which an inherited memory counts as already known.
 * @param options.skillsRoot - Directory to check for skill name conflicts.
 */
export declare function planAdoption(store: unknown, manifest: InheritanceManifest, options?: {
    threshold?: number;
    skillsRoot?: string;
}): AdoptionPlan;
/**
 * Adopts a manifest's state.
 *
 * Dry run unless `apply` is true. Writes only additions: never overwrites a memory, a
 * revision, or a skill.
 */
export declare function adoptManifest(store: unknown, manifest: InheritanceManifest, options?: {
    apply?: boolean;
    threshold?: number;
    skillsRoot?: string;
}): AdoptionPlan & {
    applied: boolean;
    written: { memories: number; revisions: number; skills: number };
};
/** Default manifest path for a store: `<storageDir>/inheritance/manifest.json`. */
export declare function defaultManifestPath(storeDir: string): string;
