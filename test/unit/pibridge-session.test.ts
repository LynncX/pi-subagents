import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { BridgeClient } from "pi-bridge/client";
import { connectPibridgeSession } from "../../src/runs/shared/pibridge-session.ts";

/** Minimal fake pi-bridge server on a unix socket: hello, request/response, settled fan-out. */
function startFakeBridge(socketPath: string) {
	let nextSeq = 0;
	let activeRequestId: string | undefined;
	const sockets = new Set<net.Socket>();
	const server = net.createServer((conn) => {
		sockets.add(conn);
		conn.write(`${JSON.stringify({ v: 2, seq: ++nextSeq, type: "hello", sessionId: "sess-1", pid: 7, model: "prov/model", sessionFile: "/s.jsonl" })}\n`);
		let buffer = "";
		conn.on("data", (chunk: Buffer) => {
			buffer += chunk.toString("utf8");
			for (;;) {
				const newline = buffer.indexOf("\n");
				if (newline === -1) return;
				const line = buffer.slice(0, newline);
				buffer = buffer.slice(newline + 1);
				if (!line.trim()) continue;
				const req = JSON.parse(line) as { id: string; type: string; message?: string };
				if (req.type === "prompt") {
					activeRequestId = req.id;
					conn.write(`${JSON.stringify({ v: 2, id: req.id, type: "response", success: true, data: { disposition: "started", requestId: req.id } })}\n`);
				} else if (req.type === "unknown-cmd") {
					conn.write(`${JSON.stringify({ v: 2, id: req.id, type: "response", success: false, error: "unknown command" })}\n`);
				} else {
					conn.write(`${JSON.stringify({ v: 2, id: req.id, type: "response", success: true, data: { head: nextSeq } })}\n`);
				}
			}
		});
	});
	return {
		ready: new Promise<void>((resolve) => server.listen(socketPath, () => resolve())),
		/** Emulate the child finishing the run started by the latest prompt. */
		settle() {
			for (const conn of sockets) conn.write(`${JSON.stringify({ v: 2, seq: ++nextSeq, type: "settled", requestId: activeRequestId, idle: true, finalAssistant: { role: "assistant", content: [{ type: "text", text: "PONG" }] } })}\n`);
		},
		close: () => new Promise<void>((resolve) => {
			for (const conn of sockets) conn.destroy();
			server.close(() => resolve());
		}),
	};
}

describe("pibridge-session", () => {
	it("handshakes through the bridge client, resolves prompt on settled, collects messages, and detaches on dispose", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pb-sess-"));
		const socketPath = path.join(dir, "bridge.sock");
		const fake = startFakeBridge(socketPath);
		// Registry the client resolves against (transport policy stays in pi-bridge).
		const registryPath = path.join(dir, "registry.json");
		fs.writeFileSync(registryPath, JSON.stringify([{ pid: process.pid, socketPath, protocol: 2, capabilities: [], sessionId: "sess-1", sessionFile: "/s.jsonl", cwd: dir, startedAt: new Date().toISOString() }]));
		try {
			await fake.ready;
			const client = new BridgeClient(registryPath);
			const session = await connectPibridgeSession({ client, target: { sessionId: "sess-1" }, runtime: { agent: "worker" } as never });
			assert.equal(session.sessionId, "sess-1");
			assert.equal(session.sessionFile, "/s.jsonl");
			const events: string[] = [];
			session.subscribe((event) => events.push(event.type));
			const prompt = session.prompt("hi");
			// The settled frame arrives on a later tick, after the prompt response.
			setTimeout(() => fake.settle(), 30);
			await prompt;
			assert.deepEqual(events, ["settled"]);
			assert.equal((session.messages.at(-1) as { content: Array<{ text?: string }> }).content[0]!.text, "PONG");
			await session.dispose();
		} finally {
			await fake.close();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});
