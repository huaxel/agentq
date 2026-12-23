// The snapshot's admission: the Pi's owner holds it, everyone else is refused.
//
// AgentQ's home is personal: subscription fees, what each subscription returned, and what the queue is doing with this
// machine's quota. Pi Roam gates its own device-level objects the same way (`admitOwner`), so this plugin does too.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { owner, person, testPlugin } from "@earendil-works/pi-roam/v1/testing";
import { AgentQSnapshot } from "../contract.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

let home = "";
let previousHome: string | undefined;

beforeEach(() => {
	previousHome = process.env.AGENTQ_HOME;
	home = fs.mkdtempSync(path.join(os.tmpdir(), "agentq-roam-server-"));
	process.env.AGENTQ_HOME = home;
});

afterEach(() => {
	if (previousHome === undefined) delete process.env.AGENTQ_HOME;
	else process.env.AGENTQ_HOME = previousHome;
	fs.rmSync(home, { recursive: true, force: true });
});

it("serves the snapshot to the Pi's owner", async () => {
	const t = await testPlugin(ROOT, { kind: "server" }, context);
	try {
		const ann = await owner(t, context);
		const snapshot = await t.root(async (ctx) => (await ctx.get(AgentQSnapshot, {})).snapshot({}, ctx), context, {
			principal: ann,
		});
		assert.equal(snapshot.home, home);
		assert.deepEqual(snapshot.queue.counts, []);
		assert.equal(typeof snapshot.generatedAt, "number");
	} finally {
		await t.close(context);
	}
});

it("refuses a person who is not the owner, and the server", async () => {
	const t = await testPlugin(ROOT, { kind: "server" }, context);
	try {
		const bea = await person(t, { name: "Bea" }, context);
		await assert.rejects(
			t.root(async (ctx) => (await ctx.get(AgentQSnapshot, {})).snapshot({}, ctx), context, { principal: bea }),
		);
		// The server holds no person's flag, so it is refused like any other non-owner caller.
		await assert.rejects(t.root((ctx) => ctx.get(AgentQSnapshot, {}), context));
	} finally {
		await t.close(context);
	}
});
