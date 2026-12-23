import { arr, bool, method, nul, num, obj, Server, type Static, str, union } from "@earendil-works/pi-roam/v1";
import { agentqPlugin } from "./plugin.ts";

export const AgentQApp = agentqPlugin.app("app");

export const CapacityRow = obj({
	path: str(),
	state: str(),
	headroomPct: union([num(), nul()]),
	resetsAt: union([str(), nul()]),
	observedAt: union([str(), nul()]),
	stale: bool(),
	reason: union([str(), nul()]),
});
export type CapacityRow = Static<typeof CapacityRow>;

export const QueueCountRow = obj({
	status: str(),
	count: num(),
});
export type QueueCountRow = Static<typeof QueueCountRow>;

export const QueueSnapshot = obj({
	available: bool(),
	counts: arr(QueueCountRow),
	error: union([str(), nul()]),
});
export type QueueSnapshot = Static<typeof QueueSnapshot>;

export const RoiPathRow = obj({
	id: str(),
	name: str(),
	roi: union([num(), str(), nul()]),
	effMult: union([num(), nul()]),
	status: str(),
});
export type RoiPathRow = Static<typeof RoiPathRow>;

export const RoiSummary = obj({
	available: bool(),
	generatedAt: union([str(), nul()]),
	totalSpend: union([num(), nul()]),
	alertCount: num(),
	paths: arr(RoiPathRow),
	error: union([str(), nul()]),
});
export type RoiSummary = Static<typeof RoiSummary>;

export const RecommendedChoice = obj({
	id: str(),
	path: str(),
	pathName: str(),
	intelligence: union([num(), nul()]),
	effectiveCostPerMTok: union([num(), nul()]),
	capacityState: str(),
	headroomPct: union([num(), nul()]),
	reasons: arr(str()),
});
export type RecommendedChoice = Static<typeof RecommendedChoice>;

export const RecommendationRow = obj({
	tier: str(),
	choice: union([RecommendedChoice, nul()]),
	eligibleCount: num(),
	rejectedCount: num(),
	topRejection: union([str(), nul()]),
});
export type RecommendationRow = Static<typeof RecommendationRow>;

export const AgentQSnapshotRow = obj({
	generatedAt: num(),
	home: str(),
	recommendations: arr(RecommendationRow),
	capacity: arr(CapacityRow),
	queue: QueueSnapshot,
	roi: RoiSummary,
	errors: arr(str()),
});
export type AgentQSnapshotRow = Static<typeof AgentQSnapshotRow>;

export const AgentQSnapshot = agentqPlugin.remote("snapshot", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	state: {},
	methods: {
		snapshot: method(obj({}), AgentQSnapshotRow),
	},
});
