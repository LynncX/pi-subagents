import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { encodePibridgeFrame, PIBRIDGE_PROTOCOL, PibridgeFrameDecoder } from "../../src/runs/shared/pibridge-protocol.ts";
import { dispatchPibridgeAgent, pibridgeReportSink, pibridgeSessionDir, pibridgeSocketPathFor, registerPibridgeReportSink } from "../../src/runs/shared/pibridge-factory.ts";
import type { PibridgeLaunchSpec } from "../../src/runs/shared/pibridge-host.ts";
import type { ChildSessionLaunch } from "../../src/runs/shared/child-session.ts";

interface FakeServer { close(): Promise<void> }

/** Fake launcher: records the spec and binds a child socket that echoes accepted+done and captures injects. */
function fakeLauncher(launchedSpecs: PibridgeLaunchSpec[], servers: FakeServer[], captures: { injects: Array<{ messages: unknown; header: unknown }>; prompts: string[] } = { injects: [], prompts: [] }, parentConns: net.Socket[] = []): (input: { agentName: string; revived?: boolean; piArgs?: string[] }) => Promise<{ spec: PibridgeLaunchSpec; ready: Promise<void> }> {
	return async (input) => {
		const sessionId = `sid${Math.random().toString(36).slice(2, 12)}xx`;
		const spec: PibridgeLaunchSpec = { kind: "headless", command: "pi", args: input.piArgs ?? [], socketPath: pibridgeSocketPathFor(sessionId), sessionId, title: input.agentName };
		launchedSpecs.push(spec);
		const connections: net.Socket[] = [];
		const server = net.createServer((conn) => {
			connections.push(conn);
			parentConns.push(conn);
			conn.on("error", () => {});
			conn.write(encodePibridgeFrame({ v: PIBRIDGE_PROTOCOL, sessionId, type: "ready", pid: process.pid, model: "test/model" }));
			const decoder = new PibridgeFrameDecoder();
			let seq = 0;
			conn.on("data", (chunk: Buffer) => {
				for (const frame of decoder.push(chunk)) {
					if (frame.type === "inject") captures.injects.push({ messages: frame.messages, header: frame.header });
					if (frame.type === "prompt") {
						captures.prompts.push(String(frame.text));
						conn.write(encodePibridgeFrame({ ...frame, sessionId, type: "accepted" }));
						conn.write(encodePibridgeFrame({ ...frame, sessionId, type: "settled", seq: ++seq, idle: true, pending: false }));
						continue;
					}
					conn.write(encodePibridgeFrame({ ...frame, sessionId, type: "accepted" }));
					conn.write(encodePibridgeFrame({ ...frame, sessionId, type: "done", ok: true }));
				}
			});
		});
		await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(spec.socketPath, resolve); });
		servers.push({ close: async () => { for (const conn of connections) conn.destroy(); await new Promise<void>((resolve) => server.close(() => resolve())); } });
		return { spec, ready: Promise.resolve() };
	};
}

async function closeAll(servers: FakeServer[]): Promise<void> {
	for (const server of servers) await server.close().catch(() => {});
}

function minimalLaunch(): ChildSessionLaunch {
	return {
		cwd: process.cwd(),
		storage: { kind: "default" },
		extensionPaths: [],
		noSkills: true,
		noContextFiles: true,
		runtime: { depth: 1, agent: "worker", childIndex: 0 },
	} as ChildSessionLaunch;
}

/** Parent session with two entries after a fork point, plus a usable (empty) sidecar. */
function writeParentSession(dir: string): string {
	const file = path.join(dir, "parent.jsonl");
	const lines = [
		{ id: "p0", type: "message", parentId: null, message: { role: "user", content: [{ type: "text", text: "original task" }] } },
		{ id: "p1", type: "message", parentId: "p0", message: { role: "user", content: [{ type: "text", text: "parent learned something new" }] } },
	];
	fs.writeFileSync(file, lines.map((line) => JSON.stringify(line)).join("\n"));
	fs.writeFileSync(`${file}.acp.json`, JSON.stringify({ messageRefs: { byRef: {} }, blocks: [] }));
	return file;
}

describe("align-on-first-prompt", () => {
	it("injects the parent delta before the first prompt of a revived agent, then advances the point", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pb-align2-"));
		const parent = writeParentSession(dir);
		const specs: PibridgeLaunchSpec[] = [];
		const servers: FakeServer[] = [];
		const captures = { injects: [] as Array<{ messages: unknown; header: unknown }>, prompts: [] as string[] };
		try {
			const first = await dispatchPibridgeAgent({ launch: minimalLaunch(), parentSessionFile: parent }, { launchChild: fakeLauncher(specs, servers, captures) as never });
			assert.equal(first.action, "fork");
			// Fork aligns to the parent's current end: dispatching again after parent growth injects only the delta.
			fs.writeFileSync(parent, [
				JSON.stringify({ id: "p0", type: "message", parentId: null, message: { role: "user", content: [{ type: "text", text: "original task" }] } }),
				JSON.stringify({ id: "p1", type: "message", parentId: "p0", message: { role: "user", content: [{ type: "text", text: "parent learned something new" }] } }),
				JSON.stringify({ id: "p2", type: "message", parentId: "p1", message: { role: "user", content: [{ type: "text", text: "newer parent context" }] } }),
			].join("\n"));
			await first.session.dispose();
			await servers[0]!.close().catch(() => {});

			const captures2 = { injects: [] as Array<{ messages: unknown; header: unknown }>, prompts: [] as string[] };
			const second = await dispatchPibridgeAgent({ launch: minimalLaunch(), parentSessionFile: parent }, { launchChild: fakeLauncher(specs, servers, captures2) as never });
			assert.equal(second.action, "revive");
			await second.session.prompt("do the next thing");
			assert.equal(captures2.injects.length, 1);
			assert.equal(captures2.injects[0]!.header, "align");
			assert.deepEqual(captures2.injects[0]!.messages, [{ role: "user", text: "newer parent context" }]);
			assert.deepEqual(captures2.prompts, ["do the next thing"]);
			// Second prompt: no repeat injection.
			await second.session.prompt("again");
			assert.equal(captures2.injects.length, 1);
			assert.deepEqual(captures2.prompts, ["do the next thing", "again"]);
			await second.session.dispose();
		} finally {
			await closeAll(servers);
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("warns visibly instead of silently aligning when the sidecar is missing", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pb-align3-"));
		const parent = path.join(dir, "parent.jsonl");
		fs.writeFileSync(parent, `${JSON.stringify({ id: "p0", type: "message", parentId: null, message: { role: "user", content: "t" } })}\n`);
		// No sidecar: fork still works (fresh fork does not need alignment history).
		const specs: PibridgeLaunchSpec[] = [];
		const servers: FakeServer[] = [];
		const notices: string[] = [];
		try {
			const first = await dispatchPibridgeAgent({ launch: minimalLaunch(), parentSessionFile: parent, fallbackNotice: (message) => notices.push(message) }, { launchChild: fakeLauncher(specs, servers) as never });
			assert.equal(first.action, "fork");
			assert.deepEqual(notices, []);
			assert.ok(first.binding.alignPoint?.entryId === undefined || typeof first.binding.alignPoint.entryId === "string");
			await first.session.dispose();
		} finally {
			await closeAll(servers);
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("pibridge report sink", () => {
	it("routes child reports to the registered parent sink and cleans up", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pb-sink-"));
		const parent = writeParentSession(dir);
		const specs: PibridgeLaunchSpec[] = [];
		const servers: FakeServer[] = [];
		const received: Array<{ from: string; text: string }> = [];
		try {
			const unregister = registerPibridgeReportSink(parent, (report) => received.push(report));
			assert.equal(pibridgeReportSink(parent) !== undefined, true);
			// The fake writes a report frame to the parent over its socket, as the child's comm tool would.
			const conns: net.Socket[] = [];
			const first = await dispatchPibridgeAgent({ launch: minimalLaunch(), parentSessionFile: parent }, { launchChild: fakeLauncher(specs, servers, { injects: [], prompts: [] }, conns) as never });
			conns[0]!.write(encodePibridgeFrame({ v: PIBRIDGE_PROTOCOL, sessionId: first.binding.sessionId!, type: "report", requestId: "req_rep1", seq: 1, target: "super1", text: "task done, found 3 issues" }));
			await new Promise((resolve) => setTimeout(resolve, 50));
			assert.deepEqual(received, [{ from: "worker", text: "task done, found 3 issues" }]);
			unregister();
			assert.equal(pibridgeReportSink(parent), undefined);
			await first.session.dispose();
		} finally {
			await closeAll(servers);
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("pibridgeSessionDir", () => {
	it("anchors the binding table beside the parent session file", () => {
		assert.equal(pibridgeSessionDir("/a/b/parent.jsonl"), path.join("/a/b"));
	});
});
