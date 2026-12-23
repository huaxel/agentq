import path from "node:path";
import { pluginFile } from "@earendil-works/chord/plugins";
import { defineFacet } from "@earendil-works/pi-roam/v1";
import { admitOwner } from "@earendil-works/pi-roam/v1/server";
import { AgentQSnapshot } from "./contract.ts";
import { readSnapshot } from "./lib/snapshot.ts";

const EMPTY_SNAPSHOT = {
	generatedAt: 0,
	home: "",
	recommendations: [],
	capacity: [],
	queue: { available: false, counts: [], error: null },
	roi: { available: false, generatedAt: null, totalSpend: null, alertCount: 0, paths: [], error: null },
	errors: [],
};

/**
 * Where the plugin thinks the checkout is: beside it, when it runs from `roam-plugin/` in the repository.
 *
 * `readSnapshot` takes this as a candidate and falls back to `AGENTQ_ROOT`, so an installed plugin (Pi Roam's
 * plugins folder, no checkout above it) is pointed at the checkout by that variable alone.
 */
function checkoutCandidate(): string {
	return path.resolve(path.dirname(pluginFile("plugin.json")), "..");
}

export default defineFacet((host) => {
	host.serve(
		AgentQSnapshot,
		(_params, _self) => ({
			snapshot: async () => {
				try {
					return readSnapshot({ root: checkoutCandidate() });
				} catch (error) {
					return {
						...EMPTY_SNAPSHOT,
						generatedAt: Date.now(),
						errors: [error instanceof Error ? error.message : String(error)],
					};
				}
			},
		}),
		// The home holds subscription fees, spend and per-path ROI: the Pi's owner's data, as Pi Roam's own
		// owner-only objects treat device-level settings. Other people, sessions' agents and the server are refused.
		{ admit: admitOwner },
	);
});
