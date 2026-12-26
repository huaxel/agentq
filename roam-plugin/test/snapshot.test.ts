import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, it } from "node:test";
import { fileURLToPath } from "node:url";
import { readSnapshot } from "../lib/snapshot.ts";

const AGENTQ_ROOT = fileURLToPath(new URL("../..", import.meta.url));

let root = "";
let previousHome: string | undefined;

function write(rel: string, value: unknown): void {
	const file = path.join(root, rel);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
}

beforeEach(() => {
	previousHome = process.env.AGENTQ_HOME;
	root = fs.mkdtempSync(path.join(os.tmpdir(), "agentq-roam-plugin-"));
	process.env.AGENTQ_HOME = root;
});

afterEach(() => {
	if (previousHome === undefined) delete process.env.AGENTQ_HOME;
	else process.env.AGENTQ_HOME = previousHome;
	fs.rmSync(root, { recursive: true, force: true });
});

it("reports a home that was never set up as one actionable line, not two ENOENTs", () => {
	const snapshot = readSnapshot({ root: AGENTQ_ROOT });
	assert.equal(snapshot.home, root);
	assert.deepEqual(snapshot.capacity, []);
	assert.deepEqual(snapshot.recommendations, []);
	assert.equal(snapshot.queue.available, false);
	assert.equal(snapshot.roi.available, false);
	assert.deepEqual(snapshot.errors, [`agentq: no setup at ${root} — run 'agentq home init' or set AGENTQ_HOME`]);
});

it("reports a missing agentq root", () => {
	const snapshot = readSnapshot({ root: path.join(root, "no-such-checkout") });
	assert.match(snapshot.errors[0] ?? "", /agentq root/);
	assert.equal(snapshot.capacity.length, 0);
});

it("reads capacity, queue counts, and the ROI summary", () => {
	write("config/roi.config.json", {
		profiles: { coding: { coding: 1 } },
		paths: [{ id: "local", name: "Local box", type: "Local", fee: 0, allowance: null, models: ["tiny-7b"] }],
	});
	write("config/runnables.json", {
		schemaVersion: 1,
		runnables: [{ id: "local/tiny-7b", path: "local", modelKey: "tiny-7b", harness: "pi" }],
	});
	const dbPath = path.join(root, "data", "orchestrator.sqlite");
	fs.mkdirSync(path.dirname(dbPath), { recursive: true });
	const db = new DatabaseSync(dbPath);
	db.exec("CREATE TABLE tasks (id TEXT PRIMARY KEY, status TEXT)");
	db.prepare("INSERT INTO tasks (id, status) VALUES (?, ?)").run("a", "pending");
	db.prepare("INSERT INTO tasks (id, status) VALUES (?, ?)").run("b", "pending");
	db.prepare("INSERT INTO tasks (id, status) VALUES (?, ?)").run("c", "succeeded");
	db.close();
	write("data/roi-output.json", {
		generatedAt: "2026-12-23T00:00:00.000Z",
		usage: { total: 12.5 },
		alerts: [{ id: "wallet", name: "Wallet" }],
		economics: [
			{ id: "local", name: "Local box", roi: "sunk", effMult: 0, status: "free at margin (your hardware)" },
			{ id: "wallet", name: "Wallet", roi: 0.4, effMult: 2.5, status: "UNDERWATER" },
		],
	});
	const snapshot = readSnapshot({ root: AGENTQ_ROOT });
	assert.deepEqual(snapshot.queue, {
		available: true,
		counts: [
			{ status: "pending", count: 2 },
			{ status: "succeeded", count: 1 },
		],
		error: null,
	});
	assert.equal(snapshot.roi.available, true);
	assert.equal(snapshot.roi.totalSpend, 12.5);
	assert.equal(snapshot.roi.alertCount, 1);
	assert.deepEqual(
		snapshot.roi.paths.map((row) => [row.id, row.roi]),
		[
			["local", "sunk"],
			["wallet", 0.4],
		],
	);
	assert.equal(snapshot.capacity.length > 0, true);
	assert.equal(
		snapshot.errors.some((line) => line.startsWith("capacity:")),
		false,
	);
});

it("reports malformed ROI output instead of throwing", () => {
	write("data/roi-output.json", "{ not json");
	const snapshot = readSnapshot({ root: AGENTQ_ROOT });
	assert.equal(snapshot.roi.available, false);
	assert.match(snapshot.roi.error ?? "", /JSON/);
});

it("prefers explicit dbPath and ignores blank AGENTQ_DB env vars", () => {
	const homeDb = path.join(root, "data", "orchestrator.sqlite");
	const explicitDb = path.join(root, "custom.sqlite");
	fs.mkdirSync(path.dirname(homeDb), { recursive: true });
	const db1 = new DatabaseSync(homeDb);
	db1.exec("CREATE TABLE tasks (id TEXT PRIMARY KEY, status TEXT)");
	db1.prepare("INSERT INTO tasks (id, status) VALUES (?, ?)").run("h1", "pending");
	db1.close();
	const db2 = new DatabaseSync(explicitDb);
	db2.exec("CREATE TABLE tasks (id TEXT PRIMARY KEY, status TEXT)");
	db2.prepare("INSERT INTO tasks (id, status) VALUES (?, ?)").run("e1", "running");
	db2.close();

	const previousDb = process.env.AGENTQ_DB;
	try {
		process.env.AGENTQ_DB = "   ";
		const fromHome = readSnapshot({ root: AGENTQ_ROOT });
		assert.deepEqual(fromHome.queue.counts, [{ status: "pending", count: 1 }]);

		process.env.AGENTQ_DB = homeDb;
		const fromExplicit = readSnapshot({ root: AGENTQ_ROOT, dbPath: explicitDb });
		assert.deepEqual(fromExplicit.queue.counts, [{ status: "running", count: 1 }]);
	} finally {
		if (previousDb === undefined) delete process.env.AGENTQ_DB;
		else process.env.AGENTQ_DB = previousDb;
	}
});

it("reads capacity and tier recommendations cleanly against the ROI package testdata/home fixture", () => {
	const fixtureHome = path.join(AGENTQ_ROOT, "node_modules", "@juanbenjumea", "roi-tracker", "testdata", "home");
	const snapshot = readSnapshot({ root: AGENTQ_ROOT, home: fixtureHome });
	assert.equal(snapshot.home, fixtureHome);
	assert.equal(snapshot.capacity.length > 0, true);
	assert.deepEqual(
		snapshot.recommendations.map((row) => row.tier),
		["small", "medium", "big"],
	);
	for (const row of snapshot.recommendations) {
		assert.equal(row.choice, null);
		assert.equal(row.rejectedCount > 0, true);
		assert.ok(row.topRejection !== null && row.topRejection.length > 0);
	}
	assert.equal(
		snapshot.errors.some((line) => line.startsWith("capacity:") || line.startsWith("recommendations:")),
		false,
	);
});

it("returns an eligible recommended route when quota and ROI scores are present", () => {
	const now = Date.parse("2026-12-23T12:00:00.000Z");
	const fresh = "2026-12-23T11:55:00.000Z";
	const resetsAt = "2026-12-23T17:00:00.000Z";
	write("config/roi.config.json", {
		profiles: { coding: { coding: 1 } },
		paths: [
			{
				id: "claudemax",
				name: "Claude Max",
				type: "Wallet",
				fee: 100,
				startDate: "20260101",
				models: ["atlas-mid"],
			},
		],
	});
	write("config/runnables.json", {
		schemaVersion: 1,
		runnables: [{ id: "claudemax/atlas-mid", path: "claudemax", modelKey: "atlas-mid", harness: "pi" }],
	});
	write("data/quota.json", {
		generatedAt: fresh,
		paths: {
			claudemax: {
				updatedAt: fresh,
				windows: [{ label: "5h", usedPercent: 25, resetsAt }],
			},
		},
	});
	write("data/roi-output.json", {
		generatedAt: fresh,
		usage: { total: 10 },
		alerts: [],
		economics: [{ id: "claudemax", name: "Claude Max", roi: 1.5, effMult: 0.7, status: "HEALTHY" }],
		models: [{ model: "provider/atlas-mid", genIntel: 42, mtok: 1.2, tierHobby: "Workhorse", speed: 80 }],
	});

	const snapshot = readSnapshot({ root: AGENTQ_ROOT, now });
	const small = snapshot.recommendations.find((row) => row.tier === "small");
	const medium = snapshot.recommendations.find((row) => row.tier === "medium");
	const big = snapshot.recommendations.find((row) => row.tier === "big");
	assert.equal(small?.choice?.id, "claudemax/atlas-mid");
	assert.equal(medium?.choice?.id, "claudemax/atlas-mid");
	assert.equal(medium?.choice?.pathName, "Claude Max");
	assert.equal(medium?.choice?.headroomPct, 75);
	assert.equal(big?.choice, null);
	assert.equal(big?.rejectedCount, 1);
});
