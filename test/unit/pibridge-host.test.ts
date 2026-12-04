import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { agentBindingPath, loadAgentBindings, resolveAgentAction, upsertAgentBinding, type AgentBindingTable } from "../../src/runs/shared/pibridge-agents.ts";
import { calibrateAlignPoint, computeAlignDelta, readSidecarBlocks, renderMessageContent } from "../../src/runs/shared/pibridge-align.ts";
import { buildPibridgeLaunchSpec, PIBRIDGE_SESSION_ID_ENV, PIBRIDGE_SOCKET_ENV, selectPibridgeTransport, waitForPibridgeSocket } from "../../src/runs/shared/pibridge-host.ts";

describe("pibridge-agents", () => {
	it("branches fork/reuse/revive on the binding table", () => {
		const table: AgentBindingTable = { agents: { worker: { sessionFile: "/tmp/worker.jsonl" } } };
		assert.deepEqual(resolveAgentAction({ agents: {} }, "worker", () => true), { action: "fork" });
		assert.deepEqual(resolveAgentAction(table, "worker", () => true), { action: "reuse", binding: table.agents.worker });
		assert.deepEqual(resolveAgentAction(table, "worker", () => false), { action: "revive", binding: table.agents.worker });
	});

	it("persists and reloads bindings atomically", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pb-agents-"));
		try {
			const previous = upsertAgentBinding(dir, "worker", { sessionFile: "/tmp/w.jsonl", description: "builder" });
			assert.equal(previous, undefined);
			const again = upsertAgentBinding(dir, "worker", { sessionFile: "/tmp/w2.jsonl", alignPoint: { entryId: "abc123" } });
			assert.deepEqual(again, { sessionFile: "/tmp/w.jsonl", description: "builder" });
			assert.equal(loadAgentBindings(dir).agents.worker?.alignPoint?.entryId, "abc123");
			assert.equal(agentBindingPath(dir), path.join(dir, "pibridge-agents.json"));
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("rejects malformed agent names", () => {
		const table: AgentBindingTable = { agents: {} };
		assert.throws(() => resolveAgentAction(table, "../evil", () => true), /must match/);
	});
});

describe("pibridge-align", () => {
	function writeSession(dir: string, entries: Array<{ id: string; type: string; role?: string; content?: unknown }>): string {
		const file = path.join(dir, "parent.jsonl");
		const lines = [{ type: "session", id: "sess0", version: 3 }, ...entries.map((e) => ({ id: e.id, type: e.type, parentId: null, ...(e.role ? { message: { role: e.role, content: e.content } } : {}) }))];
		fs.writeFileSync(file, lines.map((line) => JSON.stringify(line)).join("\n"));
		return file;
	}

	it("renders text blocks and drops thinking", () => {
		assert.equal(renderMessageContent([{ type: "thinking", text: "secret" }, { type: "text", text: "hello" }]), "hello");
		assert.equal(renderMessageContent("plain"), "plain");
	});

	it("computes the delta after the align point, excluding own reports", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pb-align-"));
		try {
			const file = writeSession(dir, [
				{ id: "e1", type: "message", role: "user", content: [{ type: "text", text: "task" }] },
				{ id: "e2", type: "message", role: "assistant", content: [{ type: "thinking", text: "hm" }, { type: "text", text: "align here" }] },
				{ id: "e3", type: "message", role: "user", content: [{ type: "text", text: "new instruction" }] },
				{ id: "e4", type: "message", role: "assistant", content: [{ type: "text", text: "worker report (already delivered)" }] },
				{ id: "e5", type: "message", role: "user", content: [{ type: "text", text: "follow up please" }] },
			]);
			const delta = computeAlignDelta(file, { entryId: "e2" }, { excludeEntryIds: new Set(["e4"]) });
			assert.deepEqual(delta.messages, [
				{ role: "user", text: "new instruction" },
				{ role: "user", text: "follow up please" },
			]);
			assert.equal(delta.newPoint.entryId, "e5");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("calibrates the align point out of a compressed block via the sidecar", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pb-align-"));
		try {
			const file = writeSession(dir, [
				{ id: "a1", type: "message", role: "user", content: "old" },
				{ id: "a2", type: "message", role: "assistant", content: "old reply" },
				{ id: "a3", type: "message", role: "user", content: "new" },
			]);
			fs.writeFileSync(`${file}.acp.json`, JSON.stringify({
				messageRefs: { byRef: { m00001: "a1", m00002: "a2" } },
				blocks: [{ blockId: "b1", startRef: "m00001", endRef: "m00002", active: true }],
			}));
			const blocks = readSidecarBlocks(file);
			assert.ok(blocks);
			assert.deepEqual(calibrateAlignPoint({ entryId: "a2" }, blocks, [{ id: "a1", type: "message" }, { id: "a2", type: "message" }, { id: "a3", type: "message" }]), { entryId: "a1" });
			assert.deepEqual(calibrateAlignPoint({ entryId: "a3" }, blocks, [{ id: "a1", type: "message" }, { id: "a2", type: "message" }, { id: "a3", type: "message" }]), { entryId: "a3" });
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("signals fallback when the sidecar is missing", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pb-align-"));
		try {
			const file = writeSession(dir, [{ id: "a1", type: "message", role: "user", content: "x" }]);
			assert.equal(readSidecarBlocks(file), undefined);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("pibridge-host", () => {
	it("selects transports in the agreed degradation order", async () => {
		assert.equal(await selectPibridgeTransport({ herdrCli: async () => true, herdrDaemon: async () => true, tmux: async () => true }), "herdr-pane");
		assert.equal(await selectPibridgeTransport({ herdrCli: async () => true, herdrDaemon: async () => false, tmux: async () => true }), "herdr-cli");
		assert.equal(await selectPibridgeTransport({ herdrCli: async () => false, tmux: async () => true }), "tmux");
		assert.equal(await selectPibridgeTransport({ herdrCli: async () => false, tmux: async () => false }), "headless");
	});

	it("builds launch specs with a revived marker and env vars", () => {
		const spec = buildPibridgeLaunchSpec({ kind: "herdr-pane", cwd: "/tmp", agentName: "worker", revived: true, sessionId: "sidtest1xxxx" });
		assert.equal(spec.title, "worker [revived]");
		assert.equal(spec.command, "herdr");
		const env = { [PIBRIDGE_SOCKET_ENV]: spec.socketPath, [PIBRIDGE_SESSION_ID_ENV]: spec.sessionId };
		assert.equal(env[PIBRIDGE_SESSION_ID_ENV], "sidtest1xxxx");
		const headless = buildPibridgeLaunchSpec({ kind: "headless", cwd: "/tmp", agentName: "worker" });
		assert.equal(headless.command, "pi");
	});

	it("waits for socket readiness and times out otherwise", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pb-host-"));
		const socketPath = path.join(dir, "child.sock");
		try {
			await assert.rejects(waitForPibridgeSocket(socketPath, 200, 50), /did not open its socket/);
			const server = net.createServer(() => {});
			await new Promise<void>((resolve) => server.listen(socketPath, resolve));
			await waitForPibridgeSocket(socketPath, 2_000, 50);
			server.close();
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});
