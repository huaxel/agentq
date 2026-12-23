import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
	AgentQSnapshotRow,
	CapacityRow,
	QueueSnapshot,
	RecommendationRow,
	RecommendedChoice,
	RoiPathRow,
	RoiSummary,
} from "../contract.ts";

/**
 * A `require` for absolute module paths.
 *
 * The base is arbitrary: `createRequire` only needs a filename to derive relative resolution from, and every require
 * here is absolute (the checkout's own path). It is not `import.meta.url` because Chord evaluates a facet script
 * without one, and `lib/snapshot.ts` is shared by the server facet and the tests.
 */
const require = createRequire(path.join(process.cwd(), "agentq-roam-plugin.cjs"));

export interface SnapshotOptions {
	/** Candidate agentq checkout root; defaults to AGENTQ_ROOT. */
	readonly root?: string;
	/** Agentq home override; defaults to AGENTQ_HOME (core resolution). */
	readonly home?: string;
	/** Queue SQLite database path override; defaults to AGENTQ_DB / AGENTQ_ORCHESTRATOR_DB / ORCHESTRATOR_DB / <home>/data/orchestrator.sqlite. */
	readonly dbPath?: string;
	readonly now?: number;
}

interface AgentqSnapshotModule {
	resolvePaths(options?: { home?: string; now?: number }): {
		home: string;
		quotaPath: string;
		roiOutputPath: string;
		runnablesPath: string;
		roiConfigPath: string | null;
		now: number | undefined;
	};
	getCapacity(options?: { home?: string; now?: number }): Array<Record<string, unknown>>;
	recommend(options?: { home?: string; now?: number; tier?: string }): {
		default: Record<string, unknown> | null;
		choices: Array<Record<string, unknown>>;
		rejected: Array<Record<string, unknown>>;
	};
}

function isAgentqRoot(candidate: string): boolean {
	return fs.existsSync(path.join(candidate, "src", "core", "snapshot.js"));
}

/** Pick the checkout that owns the core modules: an explicit candidate, then AGENTQ_ROOT. */
function resolveAgentqRoot(candidates: ReadonlyArray<string | undefined> = []): string | null {
	for (const candidate of [...candidates, process.env.AGENTQ_ROOT]) {
		if (candidate === undefined || candidate.trim() === "") continue;
		const resolved = path.resolve(candidate);
		if (isAgentqRoot(resolved)) return resolved;
	}
	return null;
}

function loadAgentqCore(root: string): AgentqSnapshotModule {
	const modulePath = path.join(root, "src", "core", "snapshot.js");
	return require(modulePath) as AgentqSnapshotModule;
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function numberOrNull(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function stringOrNull(value: unknown): string | null {
	return typeof value === "string" ? value : null;
}

function nonEmpty(value: string | undefined): string | null {
	return typeof value === "string" && value.trim() !== "" ? value : null;
}

function normalizeCapacity(entries: Array<Record<string, unknown>>): CapacityRow[] {
	return entries.map((entry) => ({
		path: typeof entry.path === "string" ? entry.path : String(entry.path ?? ""),
		state: typeof entry.state === "string" ? entry.state : "unknown",
		headroomPct: numberOrNull(entry.headroomPct),
		resetsAt: stringOrNull(entry.resetsAt),
		observedAt: stringOrNull(entry.observedAt),
		stale: entry.stale === true,
		reason: stringOrNull(entry.reason),
	}));
}

const RECOMMENDATION_TIERS = ["small", "medium", "big"] as const;

function normalizeReasons(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value.filter((item): item is string => typeof item === "string" && item.trim() !== "");
}

function normalizeChoice(entry: Record<string, unknown> | null | undefined): RecommendedChoice | null {
	if (entry === null || entry === undefined || typeof entry !== "object") return null;
	const pathId = typeof entry.path === "string" ? entry.path : String(entry.path ?? "");
	return {
		id: typeof entry.id === "string" ? entry.id : String(entry.id ?? ""),
		path: pathId,
		pathName: typeof entry.pathName === "string" && entry.pathName.trim() !== "" ? entry.pathName : pathId,
		intelligence: numberOrNull(entry.intelligence),
		effectiveCostPerMTok: numberOrNull(entry.effectiveCostPerMTok),
		capacityState: typeof entry.capacityState === "string" ? entry.capacityState : "unknown",
		headroomPct: numberOrNull(entry.headroomPct),
		reasons: normalizeReasons(entry.reasons),
	};
}

/** One rejected model and why: each model has its own reason, so the text names whose it is. */
function rejectionText(rejected: { id?: unknown; reasons?: unknown }): string | null {
	const reason = normalizeReasons(rejected.reasons).at(-1);
	if (reason === undefined) return null;
	return typeof rejected.id === "string" ? `${rejected.id}: ${reason}` : reason;
}

function readRecommendations(core: AgentqSnapshotModule, options: SnapshotOptions): RecommendationRow[] {
	return RECOMMENDATION_TIERS.map((tier) => {
		const result = core.recommend({ home: options.home, now: options.now, tier });
		const choices = Array.isArray(result.choices) ? result.choices : [];
		const rejected = Array.isArray(result.rejected) ? result.rejected : [];
		const firstRejected = rejected[0];
		// Routing appends the deciding reason after the checks the model passed, so the cause is the last one.
		const topRejection =
			firstRejected !== undefined && typeof firstRejected === "object" && firstRejected !== null
				? rejectionText(firstRejected)
				: null;
		return {
			tier,
			choice: normalizeChoice(result.default),
			eligibleCount: choices.length,
			rejectedCount: rejected.length,
			topRejection,
		};
	});
}

function emptyQueue(error: string | null = null): QueueSnapshot {
	return { available: false, counts: [], error };
}

function readQueue(dbPath: string): QueueSnapshot {
	if (!fs.existsSync(dbPath)) return emptyQueue();
	let db: DatabaseSync | undefined;
	try {
		db = new DatabaseSync(dbPath, { readOnly: true });
		const rows = db.prepare("SELECT status, COUNT(*) AS count FROM tasks GROUP BY status ORDER BY status").all();
		const counts = rows.map((row) => ({
			status: String((row as Record<string, unknown>).status ?? "unknown"),
			count: Number((row as Record<string, unknown>).count ?? 0),
		}));
		return { available: true, counts, error: null };
	} catch (error) {
		return emptyQueue(messageOf(error));
	} finally {
		db?.close();
	}
}

function emptyRoi(error: string | null = null): RoiSummary {
	return { available: false, generatedAt: null, totalSpend: null, alertCount: 0, paths: [], error };
}

function normalizeRoiPath(entry: Record<string, unknown>): RoiPathRow {
	const roi = entry.roi;
	return {
		id: typeof entry.id === "string" ? entry.id : String(entry.id ?? ""),
		name: typeof entry.name === "string" ? entry.name : String(entry.name ?? entry.id ?? ""),
		roi: typeof roi === "number" && Number.isFinite(roi) ? roi : typeof roi === "string" ? roi : null,
		effMult: numberOrNull(entry.effMult),
		status: typeof entry.status === "string" ? entry.status : "",
	};
}

function readRoi(roiOutputPath: string): RoiSummary {
	if (!fs.existsSync(roiOutputPath)) return emptyRoi();
	try {
		const raw = JSON.parse(fs.readFileSync(roiOutputPath, "utf8")) as Record<string, unknown>;
		const economics = Array.isArray(raw.economics) ? raw.economics : [];
		const usage = raw.usage && typeof raw.usage === "object" ? (raw.usage as Record<string, unknown>) : {};
		const alerts = Array.isArray(raw.alerts) ? raw.alerts : [];
		return {
			available: true,
			generatedAt: stringOrNull(raw.generatedAt),
			totalSpend: numberOrNull(usage.total),
			alertCount: alerts.length,
			paths: economics
				.filter((row): row is Record<string, unknown> => row !== null && typeof row === "object")
				.map(normalizeRoiPath),
			error: null,
		};
	} catch (error) {
		return emptyRoi(messageOf(error));
	}
}

/**
 * Whether this home has been set up at all: `agentq home init` writes the config the core reads.
 *
 * A missing `runnables.json` makes the core throw `ENOENT`, which is the truth but says nothing an operator can act on,
 * and it says it twice (capacity and recommendations read the same file). One setup line replaces both.
 */
function hasSetup(home: string): boolean {
	return fs.existsSync(path.join(home, "config", "runnables.json"));
}

export function readSnapshot(options: SnapshotOptions = {}): AgentQSnapshotRow {
	const errors: string[] = [];
	let home = "";
	const root = resolveAgentqRoot([options.root]);
	let core: AgentqSnapshotModule | undefined;
	if (root === null) {
		errors.push("agentq root: set AGENTQ_ROOT to the agentq checkout");
	} else {
		try {
			core = loadAgentqCore(root);
			home = core.resolvePaths({ home: options.home, now: options.now }).home;
		} catch (error) {
			errors.push(`agentq core: ${messageOf(error)}`);
		}
	}

	let recommendations: RecommendationRow[] = [];
	let capacity: CapacityRow[] = [];
	let roiOutputPath = "";
	if (core !== undefined) {
		const setup = home !== "" && hasSetup(home);
		if (!setup && home !== "") {
			// Not a fault: a Pi that never ran `agentq home init` has no setup to read yet.
			errors.push(`agentq: no setup at ${home} — run 'agentq home init' or set AGENTQ_HOME`);
		}
		if (setup) {
			try {
				recommendations = readRecommendations(core, options);
			} catch (error) {
				errors.push(`recommendations: ${messageOf(error)}`);
			}
			try {
				capacity = normalizeCapacity(core.getCapacity({ home: options.home, now: options.now }));
			} catch (error) {
				errors.push(`capacity: ${messageOf(error)}`);
			}
		}
		try {
			roiOutputPath = core.resolvePaths({ home: options.home, now: options.now }).roiOutputPath;
		} catch (error) {
			errors.push(`roi paths: ${messageOf(error)}`);
		}
	}

	const dbPath =
		nonEmpty(options.dbPath) ??
		nonEmpty(process.env.AGENTQ_DB) ??
		nonEmpty(process.env.AGENTQ_ORCHESTRATOR_DB) ??
		nonEmpty(process.env.ORCHESTRATOR_DB) ??
		(home !== "" ? path.join(home, "data", "orchestrator.sqlite") : "");
	const queue = dbPath !== "" ? readQueue(dbPath) : emptyQueue("agentq home unavailable");
	if (queue.error !== null) errors.push(`queue: ${queue.error}`);

	const roi = roiOutputPath !== "" ? readRoi(roiOutputPath) : emptyRoi("agentq home unavailable");
	if (roi.error !== null) errors.push(`roi: ${roi.error}`);

	return {
		generatedAt: Date.now(),
		home,
		recommendations,
		capacity,
		queue,
		roi,
		// One line per cause: two members can fail for the same reason (the core reads one file twice).
		errors: [...new Set(errors)],
	};
}
