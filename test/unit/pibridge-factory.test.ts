import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { encodePibridgeFrame, PIBRIDGE_PROTOCOL, PibridgeFrameDecoder } from "../../src/runs/shared/pibridge-protocol.ts";
import { dispatchPibridgeAgent, piArgsFromLaunch, pibridgeSocketPathFor } from "../../src/runs/shared/pibridge-factory.ts";
import type { PibridgeLaunchSpec } from "../../src/runs/shared/pibridge-host.ts";
import type { ChildSessionLaunch } from "../../src/runs/shared/child-session.ts";

interface FakeServer { close(): Promise<void> }

/** Fake launcher: records the spec and actually binds the child's fake socket. */
function fakeLauncher(launchedSpecs: PibridgeLaunchSpec[], servers: FakeServer[]): (input: { agentName: string; revived?: boolean; piArgs?: string[] }) => Promise<{ spec: PibridgeLaunchSpec; ready: Promise<void> }> {
	return async (input) => {
		const sessionId = `sid${Math.random().toString(36).slice(2, 12)}xx`;
		const spec: PibridgeLaunchSpec = { kind: "headless", command: "pi", args: input.piArgs ?? [], socketPath: pibridgeSocketPathFor(sessionId), sessionId, title: `${input.agentName}${input.revived ? " [revived]" : ""}` };
		launchedSpecs.push(spec);
		const connections: net.Socket[] = [];
		const server = net.createServer((conn) => {
			connections.push(conn);
			conn.on("error", () => {});
			conn.write(encodePibridgeFrame({ v: PIBRIDGE_PROTOCOL, sessionId, type: "ready", pid: process.pid, model: "test/model" }));
			const decoder = new PibridgeFrameDecoder();
			conn.on("data", (chunk: Buffer) => {
				for (const frame of decoder.push(chunk)) {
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

function minimalLaunch(overrides: Partial<ChildSessionLaunch> = {}): ChildSessionLaunch {
	return {
		cwd: process.cwd(),
		storage: { kind: "default" },
		extensionPaths: [],
		noSkills: true,
		noContextFiles: true,
		runtime: { depth: 1, agent: "worker", childIndex: 0, nestedRoute: undefined, permissions: undefined, toolBudget: undefined, watchdogConfig: undefined } as ChildSessionLaunch["runtime"],
		...overrides,
	} as ChildSessionLaunch;
}

describe("piArgsFromLaunch", () => {
	it("maps launch fields to pi CLI args and fork/resume sources", () => {
		const args = piArgsFromLaunch(minimalLaunch({ model: "prov/model:high", tools: ["bash", "read"], excludeTools: ["write"] } as Partial<ChildSessionLaunch> as ChildSessionLaunch), { forkParent: "/tmp/parent.jsonl" });
		assert.ok(args.includes("--fork"));
		assert.deepEqual(args.slice(args.indexOf("--fork") + 1, args.indexOf("--fork") + 2), ["/tmp/parent.jsonl"]);
		assert.ok(args.includes("--model"));
		assert.deepEqual(args.slice(args.indexOf("--tools") + 1, args.indexOf("--tools") + 2), ["bash,read"]);
		assert.ok(args.includes("--no-skills"));
		const resume = piArgsFromLaunch(minimalLaunch(), { resumeFile: "/tmp/child.jsonl" });
		assert.deepEqual(resume.slice(0, 2), ["--session", "/tmp/child.jsonl"]);
	});
});

describe("dispatchPibridgeAgent", () => {
	it("forks on first dispatch and writes the binding", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pb-fac-"));
		const parent = path.join(dir, "parent.jsonl");
		fs.writeFileSync(parent, "{}\n");
		const specs: PibridgeLaunchSpec[] = [];
		const servers: FakeServer[] = [];
		try {
			const launched = await dispatchPibridgeAgent({ launch: minimalLaunch(), parentSessionFile: parent }, { launchChild: fakeLauncher(specs, servers) as never });
			console.log("FORK-TEST: dispatched", launched.action);
			assert.equal(launched.action, "fork");
			assert.equal(specs.length, 1);
			assert.ok(specs[0]!.title === "worker");
			const binding = JSON.parse(fs.readFileSync(path.join(dir, "pibridge-agents.json"), "utf8")) as { agents: { worker?: { sessionId?: string } } };
			assert.equal(binding.agents.worker?.sessionId, specs[0]!.sessionId);
			await launched.session.dispose();
		} finally {
			await closeAll(servers);
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("revives a bound agent whose process is gone", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pb-fac-"));
		const parent = path.join(dir, "parent.jsonl");
		fs.writeFileSync(parent, "{}\n");
		const specs: PibridgeLaunchSpec[] = [];
		const servers: FakeServer[] = [];
		try {
			const first = await dispatchPibridgeAgent({ launch: minimalLaunch(), parentSessionFile: parent }, { launchChild: fakeLauncher(specs, servers) as never });
			await first.session.dispose();
			// Simulate the child process dying: its socket stops serving.
			await servers[0]!.close().catch(() => {});
			// The dispatch must launch again (revive), not error.
			const second = await dispatchPibridgeAgent({ launch: minimalLaunch(), parentSessionFile: parent }, { launchChild: fakeLauncher(specs, servers) as never });
			assert.equal(second.action, "revive");
			assert.equal(specs.length, 2);
			assert.equal(specs[1]!.title, "worker [revived]");
			assert.deepEqual(specs[1]!.args.slice(0, 2), ["--session", first.binding.sessionFile]);
			await second.session.dispose();
		} finally {
			await closeAll(servers);
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("reuses the live socket when the bound child is still serving", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pb-fac-"));
		const parent = path.join(dir, "parent.jsonl");
		fs.writeFileSync(parent, "{}\n");
		const specs: PibridgeLaunchSpec[] = [];
		const servers: FakeServer[] = [];
		try {
			const first = await dispatchPibridgeAgent({ launch: minimalLaunch(), parentSessionFile: parent }, { launchChild: fakeLauncher(specs, servers) as never });
			const second = await dispatchPibridgeAgent({ launch: minimalLaunch(), parentSessionFile: parent }, { launchChild: fakeLauncher(specs, servers) as never });
			assert.equal(second.action, "reuse");
			assert.equal(specs.length, 1);
			await second.session.dispose();
			await first.session.dispose();
		} finally {
			await closeAll(servers);
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});
