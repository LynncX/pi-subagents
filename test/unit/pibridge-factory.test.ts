import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { BridgeClient } from "pi-bridge/client";
import { dispatchPibridgeAgent } from "../../src/runs/shared/pibridge-factory.ts";
import type { LaunchedPibridgeChild, PibridgeRegistryEntry } from "../../src/runs/shared/pibridge-host.ts";

/** Same minimal fake bridge as the session test, for the reuse path. */
function startFakeBridge(socketPath: string) {
	const sockets = new Set<net.Socket>();
	const server = net.createServer((conn) => {
		sockets.add(conn);
		conn.write(`${JSON.stringify({ v: 2, seq: 0, type: "hello", sessionId: "live-1", sessionFile: "/bound.jsonl" })}\n`);
		conn.on("data", (chunk: Buffer) => {
			const text = chunk.toString("utf8");
			for (const line of text.split("\n")) {
				if (!line.trim()) continue;
				const req = JSON.parse(line) as { id: string };
				conn.write(`${JSON.stringify({ v: 2, id: req.id, type: "response", success: true, data: {} })}\n`);
			}
		});
	});
	return {
		ready: new Promise<void>((resolve) => server.listen(socketPath, () => resolve())),
		close: () => new Promise<void>((resolve) => {
			for (const conn of sockets) conn.destroy();
			server.close(() => resolve());
		}),
	};
}

function fakeLaunchChild(entry: Partial<PibridgeRegistryEntry> & { pid: number; socketPath: string }): typeof import("../../src/runs/shared/pibridge-host.ts").launchPibridgeChild {
	return (async () => ({
		spec: { command: "fake", args: [], steps: [], title: "fake", kind: "headless" as const },
		registered: Promise.resolve({ protocol: 2, sessionId: null, sessionFile: null, cwd: "/tmp", startedAt: "", ...entry } as PibridgeRegistryEntry),
	})) as unknown as LaunchedPibridgeChild extends infer T ? T : never;
}

function launchInput() {
	return { cwd: "/tmp", agentName: "worker", piArgs: [] };
}

describe("pibridge-factory dispatch", () => {
	it("forks a fresh child and binds it via the registry entry", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pb-fac-"));
		process.env.PI_BRIDGE_REGISTRY = path.join(dir, "registry.json");
		const registryFile = process.env.PI_BRIDGE_REGISTRY!;
		const entry = { pid: 11, socketPath: path.join(dir, "11.sock"), sessionId: "native-fork", sessionFile: "/sessions/fork.jsonl" };
		fs.writeFileSync(registryFile, "[]");
		const fake = startFakeBridge(entry.socketPath);
		await fake.ready;
		try {
			const parent = path.join(dir, "parent.jsonl");
			fs.writeFileSync(parent, `${JSON.stringify({ type: "session" })}\n${JSON.stringify({ type: "message", id: "m1", message: { role: "user", content: "task" } })}\n`);
			const result = await dispatchPibridgeAgent({ launch: { cwd: "/tmp", runtime: { agent: "worker", runId: "r1" } } as never, parentSessionFile: parent }, { launchChild: fakeLaunchChild(entry) as never, bridge: new BridgeClient(registryFile) });
			assert.equal(result.action, "fork");
			const table = JSON.parse(fs.readFileSync(path.join(dir, "pibridge-agents.json"), "utf8")) as { agents: Record<string, { sessionId?: string; alignPoint?: { entryId: string } }> };
			assert.equal(table.agents.worker!.sessionId, "native-fork");
			assert.equal(table.agents.worker!.alignPoint!.entryId, "m1");
			await result.session.dispose();
		} finally {
			await fake.close();
			delete process.env.PI_BRIDGE_REGISTRY;
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("reuses the live socket of a bound child instead of launching", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pb-fac-"));
		process.env.PI_BRIDGE_REGISTRY = path.join(dir, "registry.json");
		const registryFile = process.env.PI_BRIDGE_REGISTRY!;
		const socketPath = path.join(dir, "live.sock");
		const fake = startFakeBridge(socketPath);
		await fake.ready;
		fs.writeFileSync(registryFile, JSON.stringify([{ pid: process.pid, socketPath, protocol: 2, sessionId: "live-1", sessionFile: "/bound.jsonl", cwd: "/tmp", startedAt: "" }]));
		fs.writeFileSync(path.join(dir, "pibridge-agents.json"), JSON.stringify({ agents: { worker: { sessionFile: "/bound.jsonl", sessionId: "live-1" } } }));
		const parent = path.join(dir, "parent.jsonl");
		fs.writeFileSync(parent, "");
		let launched = false;
		try {
			const result = await dispatchPibridgeAgent({ launch: { cwd: "/tmp", runtime: { agent: "worker", runId: "r2" } } as never, parentSessionFile: parent }, { launchChild: (async () => { launched = true; throw new Error("must not launch"); }) as never, bridge: new BridgeClient(registryFile) });
			assert.equal(result.action, "reuse");
			assert.equal(launched, false);
			assert.equal(result.session.sessionId, "live-1");
			await result.session.dispose();
		} finally {
			await fake.close();
			delete process.env.PI_BRIDGE_REGISTRY;
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("revives a bound child from its session file when the process is gone", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pb-fac-"));
		process.env.PI_BRIDGE_REGISTRY = path.join(dir, "registry.json");
		const registryFile = process.env.PI_BRIDGE_REGISTRY!;
		fs.writeFileSync(registryFile, "[]");
		fs.writeFileSync(path.join(dir, "pibridge-agents.json"), JSON.stringify({ agents: { worker: { sessionFile: "/bound.jsonl", sessionId: "gone", alignPoint: { entryId: "m0" } } } }));
		const fake = startFakeBridge(path.join(dir, "revived.sock"));
		await fake.ready;
		let capturedArgs: string[] = [];
		try {
			const launchChild = (async (input: { piArgs?: string[] }) => {
				capturedArgs = input.piArgs ?? [];
				const entry = { pid: 33, socketPath: path.join(dir, "revived.sock"), sessionId: "revived-1", sessionFile: "/bound.jsonl" };
				return {
					spec: { command: "fake", args: [], steps: [], title: "worker [revived]", kind: "headless" as const },
					registered: Promise.resolve({ protocol: 2, sessionId: null, sessionFile: null, cwd: "/tmp", startedAt: "", ...entry } as PibridgeRegistryEntry),
				} as LaunchedPibridgeChild;
			}) as never;
			const parent = path.join(dir, "parent.jsonl");
			fs.writeFileSync(parent, `${JSON.stringify({ type: "session" })}\n`);
			const result = await dispatchPibridgeAgent({ launch: { cwd: "/tmp", runtime: { agent: "worker", runId: "r3" } } as never, parentSessionFile: parent }, { launchChild, bridge: new BridgeClient(registryFile) });
			assert.equal(result.action, "revive");
			assert.deepEqual(capturedArgs.slice(0, 2), ["--session", "/bound.jsonl"]);
			// A revive keeps its stored align point.
			assert.deepEqual(result.binding.alignPoint, { entryId: "m0" });
			await result.session.dispose();
		} finally {
			await fake.close();
			delete process.env.PI_BRIDGE_REGISTRY;
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});
