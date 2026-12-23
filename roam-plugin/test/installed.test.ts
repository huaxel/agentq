// The plugin where Pi Roam would install it: outside the checkout.
//
// `roam-plugin/` runs from the repository during development, so its checkout sits beside it. Installed by Pi Roam it
// lives in a plugins folder with no checkout above it, and only `AGENTQ_ROOT` can point it back. That path is
// documented but was never exercised; this copies the plugin the way an install does (its own folder, its own
// `node_modules`) and holds the snapshot through it.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { owner, testPlugin } from "@earendil-works/pi-roam/v1/testing";
import { AgentQSnapshot } from "../contract.ts";

const PLUGIN = fileURLToPath(new URL("../", import.meta.url));
const CHECKOUT = fileURLToPath(new URL("../../", import.meta.url));

/** What an install leaves out of the folder: the repository and the tests. */
const NOT_INSTALLED = new Set(["node_modules", "test"]);

let installed = "";

function install(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentq-roam-installed-"));
	fs.cpSync(PLUGIN, dir, {
		recursive: true,
		filter: (source) => !NOT_INSTALLED.has(path.basename(source)),
	});
	// A package install brings its dependencies; the repository's are the same build.
	fs.symlinkSync(path.join(PLUGIN, "node_modules"), path.join(dir, "node_modules"), "dir");
	return dir;
}

/** An AgentQ home holding one queue row and one ROI path, so a snapshot can only come from here. */
function home(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentq-roam-home-"));
	const dbPath = path.join(dir, "data", "orchestrator.sqlite");
	fs.mkdirSync(path.dirname(dbPath), { recursive: true });
	const db = new DatabaseSync(dbPath);
	db.exec("CREATE TABLE tasks (id TEXT PRIMARY KEY, status TEXT)");
	db.prepare("INSERT INTO tasks (id, status) VALUES (?, ?)").run("a", "pending");
	db.close();
	fs.writeFileSync(
		path.join(dir, "data", "roi-output.json"),
		JSON.stringify({
			generatedAt: "2026-12-23T00:00:00.000Z",
			usage: { total: 7.5 },
			alerts: [],
			economics: [{ id: "box", name: "Local box", roi: "sunk", effMult: 0, status: "free at margin" }],
		}),
	);
	return dir;
}

const previousRoot = process.env.AGENTQ_ROOT;
const previousHome = process.env.AGENTQ_HOME;

afterEach(() => {
	if (previousRoot === undefined) delete process.env.AGENTQ_ROOT;
	else process.env.AGENTQ_ROOT = previousRoot;
	if (previousHome === undefined) delete process.env.AGENTQ_HOME;
	else process.env.AGENTQ_HOME = previousHome;
	for (const dir of [installed, homes.at(-1)]) if (dir !== undefined) fs.rmSync(dir, { recursive: true, force: true });
	installed = "";
	homes.length = 0;
});

const homes: string[] = [];

it("reads an installed plugin's snapshot through AGENTQ_ROOT", async () => {
	installed = install();
	const homeDir = home();
	homes.push(homeDir);
	process.env.AGENTQ_HOME = homeDir;
	process.env.AGENTQ_ROOT = CHECKOUT;

	const t = await testPlugin(installed, { kind: "server" }, context);
	try {
		const ann = await owner(t, context);
		const snapshot = await t.root(async (ctx) => (await ctx.get(AgentQSnapshot, {})).snapshot({}, ctx), context, {
			principal: ann,
		});
		assert.equal(snapshot.home, homeDir);
		assert.deepEqual(snapshot.queue.counts, [{ status: "pending", count: 1 }]);
		assert.equal(snapshot.roi.totalSpend, 7.5);
		assert.deepEqual(
			snapshot.roi.paths.map((row) => [row.id, row.roi]),
			[["box", "sunk"]],
		);
		assert.equal(
			snapshot.errors.some((line) => line.includes("agentq root")),
			false,
			`an installed plugin found the checkout: ${snapshot.errors.join("; ")}`,
		);
	} finally {
		await t.close(context);
	}
});

it("says how to point an installed plugin at the checkout when nothing does", async () => {
	installed = install();
	const homeDir = home();
	homes.push(homeDir);
	process.env.AGENTQ_HOME = homeDir;
	delete process.env.AGENTQ_ROOT;

	const t = await testPlugin(installed, { kind: "server" }, context);
	try {
		const ann = await owner(t, context);
		const snapshot = await t.root(async (ctx) => (await ctx.get(AgentQSnapshot, {})).snapshot({}, ctx), context, {
			principal: ann,
		});
		assert.equal(snapshot.home, "");
		assert.equal(snapshot.recommendations.length, 0);
		assert.match(snapshot.errors[0] ?? "", /agentq root: set AGENTQ_ROOT to the agentq checkout/);
		// The home comes from AgentQ core, so without a checkout nothing is read at all: no card invents data.
		assert.equal(snapshot.queue.available, false);
		assert.deepEqual(snapshot.queue.counts, []);
		assert.equal(snapshot.roi.available, false);
	} finally {
		await t.close(context);
	}
});
