import { agentqPlugin } from "./plugin.ts";

/**
 * A dollar amount with AgentQ's own precision: two decimals from $1, four below it.
 *
 * The rule is the CLI's (`src/interfaces/cli/format.js`, `dollars`): an allowance-scaled subscription price is a
 * fraction of a cent, and `$0.00` would hide the ordering these figures exist to show.
 */
function dollars(value: number): string {
	return `$${Math.abs(value) >= 1 ? value.toFixed(2) : value.toFixed(4)}`;
}

export const messages = agentqPlugin.messages({
	en: {
		appTitle: "AgentQ",
		title: "AgentQ overview",
		refresh: "Refresh",
		loading: "Loading AgentQ snapshot...",
		failed: "Could not load the AgentQ snapshot.",
		unavailable: "AgentQ data is for this Pi's owner.",
		recommendationsTitle: "Recommended routes",
		recommendationsEmpty: "No routing recommendations available.",
		recommendationNone: (rejected: number) => `no eligible route (${rejected} rejected)`,
		recommendationExample: (rejection: string) => `e.g. ${rejection}`,
		recommendationCost: (cost: number) => `${dollars(cost)}/MTok`,
		capacityTitle: "Capacity",
		capacityEmpty: "No runnable paths reported.",
		// Percent of quota left, as the CLI words it (`capacityText`), so both read the same.
		capacityLeft: (value: number) => `${Math.round(value)}% left`,
		// `unknown` never shows a percent: the number is a placeholder there (no windows means 100, stale data keeps
		// an old figure), and the reason is what the caller can act on. The CLI's `capacityText` drops it too.
		capacityUnknown: (reason: string) => (reason === "" ? "unknown" : `unknown (${reason})`),
		queueTitle: "Queue",
		queueUnavailable: "Queue database unavailable.",
		queueEmpty: "No tasks yet.",
		queueCount: (status: string, count: number) => `${status}: ${count}`,
		roiTitle: "Subscription ROI",
		roiUnavailable: "ROI output unavailable.",
		roiGenerated: (at: string) => `generated ${at}`,
		roiSpend: (value: number) => `total spend ${dollars(value)}`,
		roiAlerts: (count: number) => `${count} underwater alert(s)`,
		// Two decimals as AgentQ's dashboard shows it; a word (`sunk`, `n/a`) stands as it is.
		roiValue: (value: number | string) => `(ROI ${typeof value === "number" ? value.toFixed(2) : value})`,
		roiEmpty: "No subscription paths reported.",
		errorsTitle: "Read errors",
	},
});
