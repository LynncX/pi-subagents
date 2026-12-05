import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { buildPibridgeLaunchSpec, findPibridgeEntry, parseHerdrPaneId, readPibridgeRegistry, selectPibridgeTransport, waitForPibridgeRegistration, type PibridgeRegistryEntry } from "../../src/runs/shared/pibridge-host.ts";

describe("pibridge-host", () => {
	it("selects transports in the agreed degradation order", async () => {
		assert.equal(await selectPibridgeTransport({ herdrCli: async () => true, herdrDaemon: async () => true, tmux: async () => true }), "herdr-pane");
		assert.equal(await selectPibridgeTransport({ herdrCli: async () => true, herdrDaemon: async () => false, tmux: async () => true }), "herdr-cli");
		assert.equal(await selectPibridgeTransport({ herdrCli: async () => false, tmux: async () => true }), "tmux");
		assert.equal(await selectPibridgeTransport({ herdrCli: async () => false, tmux: async () => false }), "headless");
	});

	it("builds panes with PI_SUBAGENT_CHILD=1 so the child's ambient subagents copy stays inert", () => {
		const herdr = buildPibridgeLaunchSpec({ kind: "herdr-pane", cwd: "/tmp", agentName: "worker", revived: true, piArgs: ["--fork", "/p.jsonl"] });
		assert.equal(herdr.title, "worker [revived]");
		assert.equal(herdr.steps[0]!.paneIdFromJson, true);
		// herdr steps are shell-quoted so herdr's own parser never eats pi flags.
		assert.deepEqual(herdr.steps[1]!.args, ["pane", "run", "{paneId}", "env", "PI_SUBAGENT_CHILD=1", "pi", "'--fork'", "/p.jsonl"]);
		const tmux = buildPibridgeLaunchSpec({ kind: "tmux", cwd: "/tmp", agentName: "worker" });
		assert.equal(tmux.steps[0]!.args.includes("-c"), true);
		assert.deepEqual(tmux.steps[0]!.args.slice(tmux.steps[0]!.args.indexOf("--") + 1), ["env", "PI_SUBAGENT_CHILD=1", "pi"]);
		const headless = buildPibridgeLaunchSpec({ kind: "headless", cwd: "/tmp", agentName: "worker" });
		assert.equal(headless.command, "env");
		assert.deepEqual(headless.args, ["PI_SUBAGENT_CHILD=1", "pi", "--mode", "rpc"]);
	});

	it("parses the herdr pane id from a tab-create reply", () => {
		assert.equal(parseHerdrPaneId('{"result":{"root_pane":{"pane_id":"wE:p1"}}}'), "wE:p1");
		assert.equal(parseHerdrPaneId("not json"), undefined);
	});

	it("discovers the child as a registry delta and matches bound entries", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pb-reg-"));
		const registryFile = path.join(dir, "registry.json");
		process.env.PI_BRIDGE_REGISTRY = registryFile;
		const entry: PibridgeRegistryEntry = { pid: process.pid, socketPath: path.join(dir, "424242.sock"), protocol: 2, sessionId: "native-1", sessionFile: "/sessions/child.jsonl", cwd: "/tmp", startedAt: new Date().toISOString() };
		try {
			assert.deepEqual(readPibridgeRegistry(), []);
			fs.writeFileSync(registryFile, JSON.stringify([entry]));
			assert.deepEqual(findPibridgeEntry({ sessionFile: entry.sessionFile }), entry);
			assert.equal(findPibridgeEntry({ sessionFile: "/none.jsonl" }), undefined);
			// A dead pid must not count as a live reuse target (stale registry rows).
			const dead = { ...entry, pid: 424242, sessionId: "dead-1", sessionFile: "/sessions/dead.jsonl" };
			fs.writeFileSync(registryFile, JSON.stringify([entry, dead]));
			assert.equal(findPibridgeEntry({ sessionFile: dead.sessionFile }), undefined);
			const seen = await waitForPibridgeRegistration(new Set([1, 2, 3]), 2_000, 50, "/tmp");
			assert.equal(seen.pid, entry.pid);
			await assert.rejects(waitForPibridgeRegistration(new Set([entry.pid, dead.pid]), 200, 50), /did not register/);
		} finally {
			delete process.env.PI_BRIDGE_REGISTRY;
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});
