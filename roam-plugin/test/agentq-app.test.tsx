import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { allow, constant, BACKGROUND_CONTEXT as context, deny } from "@earendil-works/pi-roam/v1";
import { DESKTOP, ids } from "@earendil-works/pi-roam/v1/testing";
import { type PageStandIns, pageStandIns, type StandIn } from "@earendil-works/pi-roam/v1/testing/page";
import { PageView, usePageView } from "@earendil-works/pi-roam/v1/web";
import { waitFor } from "@testing-library/dom";
import { AgentQApp, AgentQSnapshot, type AgentQSnapshotRow } from "../contract.ts";
import agentqWeb from "../web.tsx";

const FIRST_SNAPSHOT: AgentQSnapshotRow = {
	generatedAt: 1_766_448_000_000,
	home: "/tmp/agentq-home",
	recommendations: [
		{
			tier: "medium",
			choice: {
				id: "claude-max/claude-sonnet",
				path: "claude-max",
				pathName: "Claude Max",
				intelligence: 44,
				effectiveCostPerMTok: 1.2,
				capacityState: "available",
				headroomPct: 72.4,
				reasons: [],
			},
			eligibleCount: 2,
			rejectedCount: 1,
			topRejection: null,
		},
		{
			tier: "small",
			choice: {
				id: "local/tiny-7b",
				path: "local",
				pathName: "Local box",
				intelligence: 31,
				effectiveCostPerMTok: 0.042,
				capacityState: "available",
				headroomPct: 100,
				reasons: [],
			},
			eligibleCount: 1,
			rejectedCount: 0,
			topRejection: null,
		},
		{
			tier: "big",
			choice: null,
			eligibleCount: 0,
			rejectedCount: 4,
			topRejection: "local/tiny-7b: below floor 45",
		},
	],
	capacity: [
		{
			path: "claude-max",
			state: "available",
			headroomPct: 72.4,
			resetsAt: null,
			observedAt: "2026-12-23T00:00:00.000Z",
			stale: false,
			reason: null,
		},
		{
			// No fresh observation: core answers 100 as a placeholder and says why.
			path: "codex",
			state: "unknown",
			headroomPct: 100,
			resetsAt: null,
			observedAt: null,
			stale: true,
			reason: "quota data stale",
		},
	],
	queue: {
		available: true,
		counts: [
			{ status: "pending", count: 3 },
			{ status: "succeeded", count: 7 },
		],
		error: null,
	},
	roi: {
		available: true,
		generatedAt: "2026-12-23T00:00:00.000Z",
		totalSpend: 14.5,
		alertCount: 1,
		paths: [
			{ id: "claude-max", name: "Claude Max", roi: 1.8, effMult: 0.6, status: "HEALTHY" },
			{ id: "wallet", name: "Wallet", roi: 0.09181015769571074, effMult: 2.5, status: "UNDERWATER" },
		],
		error: null,
	},
	errors: [],
};

const SECOND_SNAPSHOT: AgentQSnapshotRow = {
	...FIRST_SNAPSHOT,
	generatedAt: 1_766_448_060_000,
	queue: {
		available: true,
		counts: [{ status: "succeeded", count: 10 }],
		error: null,
	},
	errors: ["capacity: stale quota"],
};

const EMPTY_SNAPSHOT: AgentQSnapshotRow = {
	generatedAt: 1_766_448_000_000,
	home: "/tmp/empty-home",
	recommendations: [],
	capacity: [],
	queue: { available: false, counts: [], error: null },
	roi: { available: false, generatedAt: null, totalSpend: null, alertCount: 0, paths: [], error: "bad JSON" },
	errors: ["roi: bad JSON"],
};

function Page() {
	return <PageView current page={usePageView()} />;
}

let page: PageStandIns | undefined;

afterEach(async () => {
	const done = page;
	page = undefined;
	if (done === undefined) return;
	try {
		assert.deepEqual(done.errors, []);
	} finally {
		await done.close(context);
	}
});

/** The snapshot as the plugin serves it: the owner holds it, anyone else is refused (`admitOwner` on the server). */
const NOT_OWNER = "things: the owner's only";

function serveSnapshots(snapshots: readonly AgentQSnapshotRow[], owner: boolean): StandIn {
	let index = 0;
	return {
		serve: (host) => {
			host.serve(
				AgentQSnapshot,
				() => ({
					snapshot: async () => {
						const current = snapshots[Math.min(index, snapshots.length - 1)];
						index += 1;
						return current;
					},
				}),
				{ admit: () => constant(owner ? allow({}) : deny(NOT_OWNER)) },
			);
		},
	};
}

async function openAgentQ(
	snapshots: readonly AgentQSnapshotRow[],
	options?: { owner?: boolean; failHold?: boolean },
): Promise<PageStandIns> {
	const owner = options?.owner ?? true;
	page = await pageStandIns(
		{
			as: { person: ids.person("anna"), name: "Anna", owner },
			tree: { workspace: ids.workspace("pi"), kind: ids.kind("pi.things.pi"), name: "Root" },
			builtIns: ["things"],
			facets: [{ name: "local.agentq", facet: agentqWeb }],
			serve: [serveSnapshots(snapshots, owner)],
			address: `/?app=${AgentQApp}`,
			viewport: DESKTOP,
		},
		context,
	);
	if (options?.failHold) page.behavior.failHolds(AgentQSnapshot, "snapshot service down");
	page.render(<Page />);
	return page;
}

describe("AgentQ app page, on stand-ins", () => {
	it("renders queue, capacity, and ROI data and updates on refresh", async () => {
		const opened = await openAgentQ([FIRST_SNAPSHOT, SECOND_SNAPSHOT]);

		await waitFor(() => {
			assert.ok(document.querySelector('[data-agentq-queue-status="pending"]'));
		});

		assert.match(
			document.querySelector('[data-agentq-recommendation-tier="medium"]')?.textContent ?? "",
			/claude-max\/claude-sonnet via Claude Max \(72% left\) · \$1\.20\/MTok/,
		);
		// A fraction of a cent keeps its digits: two decimals here would read `$0.04` for both a tenth and a hundredth.
		assert.match(
			document.querySelector('[data-agentq-recommendation-tier="small"]')?.textContent ?? "",
			/local\/tiny-7b via Local box \(100% left\) · \$0\.0420\/MTok/,
		);
		assert.match(
			document.querySelector('[data-agentq-recommendation-tier="big"]')?.textContent ?? "",
			/no eligible route \(4 rejected\), e\.g\. local\/tiny-7b: below floor 45$/,
		);
		assert.match(document.querySelector('[data-agentq-queue-status="pending"]')?.textContent ?? "", /pending: 3/);
		assert.match(
			document.querySelector('[data-agentq-capacity-path="claude-max"]')?.textContent ?? "",
			/available \(72% left\)/,
		);
		// An unknown path shows its reason, never the placeholder percentage core carries with it.
		const unknown = document.querySelector('[data-agentq-capacity-path="codex"]')?.textContent ?? "";
		assert.match(unknown, /^codex: unknown \(quota data stale\)$/);
		assert.doesNotMatch(unknown, /% left/);
		assert.match(
			document.querySelector('[data-agentq-roi-path="wallet"]')?.textContent ?? "",
			/UNDERWATER \(ROI 0\.09\)$/,
		);
		assert.match(document.querySelector("[data-agentq-roi]")?.textContent ?? "", /total spend \$14\.50/);
		assert.equal(document.querySelector("[data-agentq-errors]"), null);

		await opened.user.click(opened.screen.getByRole("button", { name: "Refresh" }));

		await waitFor(() => {
			assert.match(
				document.querySelector('[data-agentq-queue-status="succeeded"]')?.textContent ?? "",
				/succeeded: 10/,
			);
			assert.ok(document.querySelector("[data-agentq-errors]"));
		});
		assert.match(document.querySelector("[data-agentq-errors]")?.textContent ?? "", /stale quota/);
	});

	it("renders unavailable queue and ROI states cleanly", async () => {
		await openAgentQ([EMPTY_SNAPSHOT]);

		await waitFor(() => {
			assert.ok(document.querySelector("[data-agentq-queue]"));
		});
		assert.match(
			document.querySelector("[data-agentq-recommendations]")?.textContent ?? "",
			/No routing recommendations available/,
		);
		assert.match(document.querySelector("[data-agentq-queue]")?.textContent ?? "", /Queue database unavailable/);
		assert.match(document.querySelector("[data-agentq-capacity]")?.textContent ?? "", /No runnable paths reported/);
		assert.match(document.querySelector("[data-agentq-roi]")?.textContent ?? "", /ROI output unavailable. bad JSON/);
	});

	it("tells a person who is not the owner that the data is the owner's", async () => {
		await openAgentQ([FIRST_SNAPSHOT], { owner: false });

		await waitFor(
			() => {
				assert.match(document.body.textContent ?? "", /AgentQ data is for this Pi's owner\./);
			},
			{ timeout: 1500 },
		);
		// Nothing of the snapshot is drawn for them: no card, no figures.
		assert.equal(document.querySelector("[data-agentq-queue]"), null);
		assert.equal(document.querySelector("[data-agentq-capacity]"), null);
		assert.equal(document.querySelector("[data-agentq-roi]"), null);
		assert.doesNotMatch(document.body.textContent ?? "", /claude-max|pending: 3|UNDERWATER/);
	});

	it("shows the error line when the snapshot hold fails", async () => {
		await openAgentQ([FIRST_SNAPSHOT], { failHold: true });

		await waitFor(() => {
			assert.match(document.body.textContent ?? "", /snapshot service down/);
		});
	});
});
