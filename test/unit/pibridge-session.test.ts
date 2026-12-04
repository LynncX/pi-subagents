import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { encodePibridgeFrame, PIBRIDGE_PROTOCOL, PibridgeFrameDecoder } from "../../src/runs/shared/pibridge-protocol.ts";
import { connectPibridgeSession, PiBridgeSession, PibridgeChannel } from "../../src/runs/shared/pibridge-session.ts";

type Reply = (frame: Record<string, unknown>) => void;

/** Minimal child-side fake: a Unix socket server speaking the pi-bridge v2 frames a real pi-bridge extension will speak. */
async function withFakeChild<T>(behavior: (frame: Record<string, unknown>, reply: Reply, child: { seq: number }, sessionId: string) => void, action: (socketPath: string, sessionId: string, child: { seq: number }) => Promise<T>): Promise<T> {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibridge-"));
	const socketPath = path.join(dir, "child.sock");
	const sessionId = `sid${Math.random().toString(36).slice(2, 10)}xxxx`;
	const child = { seq: 0 };
	const connections: net.Socket[] = [];
	const server = net.createServer((conn) => {
		connections.push(conn);
		conn.on("error", () => {});
		conn.write(encodePibridgeFrame({ v: PIBRIDGE_PROTOCOL, sessionId, type: "ready", pid: process.pid, model: "test/model" }));
		const decoder = new PibridgeFrameDecoder();
		conn.on("data", (chunk: Buffer) => {
			for (const frame of decoder.push(chunk)) {
				try {
					behavior(frame as Record<string, unknown>, (reply) => conn.write(encodePibridgeFrame({ ...reply, sessionId })), child, sessionId);
				} catch (error) {
					conn.write(encodePibridgeFrame({ v: PIBRIDGE_PROTOCOL, sessionId, type: "done", requestId: (frame as Record<string, unknown>).requestId, ok: false, error: String(error) }));
				}
			}
		});
	});
	await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socketPath, resolve); });
	try {
		return await action(socketPath, sessionId, child);
	} finally {
		for (const conn of connections) conn.destroy();
		await new Promise<void>((resolve) => server.close(() => resolve()));
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

function respond(sessionId: string, frame: Record<string, unknown>, type: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
	return { v: PIBRIDGE_PROTOCOL, sessionId, type, requestId: frame.requestId, ...extra };
}

describe("pibridge-protocol", () => {
	it("round-trips frames across chunk boundaries", () => {
		const decoder = new PibridgeFrameDecoder();
		const bytes = Buffer.concat([
			encodePibridgeFrame({ v: PIBRIDGE_PROTOCOL, sessionId: "abcd1234", type: "ready" }),
			encodePibridgeFrame({ v: PIBRIDGE_PROTOCOL, sessionId: "abcd1234", type: "event", seq: 1, event: { type: "message_end" } }),
		]);
		assert.equal(decoder.push(bytes.subarray(0, 5)).length, 0);
		assert.equal(decoder.push(bytes.subarray(5)).length, 2);
		assert.doesNotThrow(() => decoder.end());
	});

	it("rejects wrong protocol versions", () => {
		const decoder = new PibridgeFrameDecoder();
		assert.throws(() => decoder.push(Buffer.from(`${JSON.stringify({ v: 1, type: "ready" })}\n`)), /protocol mismatch/);
	});

	it("rejects oversized frames", () => {
		const decoder = new PibridgeFrameDecoder();
		assert.throws(() => decoder.push(Buffer.alloc(1024 * 1024 + 1, 0x61)), /exceeds/);
	});
});

describe("PibridgeChannel", () => {
	it("resolves a command only after accepted then done", async () => {
		await withFakeChild((frame, reply, child, sessionId) => {
			if (frame.type === "abort") {
				reply(respond(sessionId, frame, "accepted"));
				setTimeout(() => reply(respond(sessionId, frame, "done", { ok: true })), 10);
				child.seq++;
			}
		}, async (socketPath, sessionId) => {
			const channel = new PibridgeChannel(socketPath, sessionId);
			try {
				const done = await channel.command("abort", "req_abrt1", {});
				assert.equal(done.type, "done");
				assert.equal(done.ok, true);
			} finally {
				channel.close();
			}
		});
	});

	it("fails waiters when the connection drops", async () => {
		await withFakeChild(() => {}, async (socketPath, sessionId) => {
			const channel = new PibridgeChannel(socketPath, sessionId);
			const pending = channel.command("steer", "req_ster1", { text: "hi" });
			channel.fail(new Error("pi-bridge connection was lost; task state is unknown."));
			await assert.rejects(pending, /lost/);
			channel.close();
		});
	});
});

describe("PiBridgeSession", () => {
	it("runs the full lifecycle: launch, prompt, events, settled, inject, dispose", async () => {
		await withFakeChild((frame, reply, child, sessionId) => {
			switch (frame.type) {
				case "launch": {
					reply(respond(sessionId, frame, "accepted"));
					setTimeout(() => reply(respond(sessionId, frame, "done", { ackTools: ["bash"] })), 5);
					break;
				}
				case "prompt": {
					assert.equal(frame.text, "do the thing");
					reply(respond(sessionId, frame, "accepted"));
					setTimeout(() => {
						reply({ v: PIBRIDGE_PROTOCOL, sessionId, type: "event", seq: ++child.seq, event: { type: "message_end", message: { role: "assistant", content: "working" } } });
						reply(respond(sessionId, frame, "settled", { seq: ++child.seq, idle: true, pending: false }));
					}, 10);
					break;
				}
				case "inject": {
					assert.deepEqual(frame.messages, [{ role: "user", text: "⧈ align: context delta" }]);
					assert.equal(frame.header, "align");
					reply(respond(sessionId, frame, "accepted"));
					setTimeout(() => reply(respond(sessionId, frame, "done", { ok: true })), 5);
					break;
				}
				case "dispose": {
					reply(respond(sessionId, frame, "accepted"));
					setTimeout(() => reply(respond(sessionId, frame, "done", { ok: true })), 5);
					break;
				}
			}
		}, async (socketPath, sessionId) => {
			const session = await connectPibridgeSession({ socketPath, sessionId, session: { model: "test/model" }, agent: { name: "worker" } });
			const received: string[] = [];
			session.subscribe((event) => received.push(event.type));
			try {
				await session.prompt("do the thing");
				assert.ok(received.includes("message_end"));
				assert.ok(received.includes("agent_settled"));
				assert.equal(session.messages.length, 1);
				assert.equal(session.modelId, "test/model");
				await session.inject([{ role: "user", text: "⧈ align: context delta" }], "align");
				await session.dispose();
			} finally {
				session.dispose();
			}
		});
	});

	it("surfaces report frames to the onReport callback and acks them", async () => {
		await withFakeChild((frame, reply, child, sessionId) => {
			if (frame.type === "armed") {
				setTimeout(() => reply({ v: PIBRIDGE_PROTOCOL, sessionId, type: "report", requestId: frame.requestId, seq: ++child.seq, target: "super1", text: "done with task" }), 10);
			}
		}, async (socketPath, sessionId) => {
			const reports: { target: string; text: string }[] = [];
			const channel = new PibridgeChannel(socketPath, sessionId);
			const session = new PiBridgeSession(channel, { runtime: {}, onReport: (report) => reports.push({ target: report.target, text: report.text }) });
			channel.send({ v: PIBRIDGE_PROTOCOL, sessionId, type: "armed", requestId: "req_arm1" });
			await new Promise((resolve) => setTimeout(resolve, 50));
			try {
				assert.deepEqual(reports, [{ target: "super1", text: "done with task" }]);
			} finally {
				session.dispose();
			}
		});
	});

	it("rejects prompt when the child settles with a non-empty queue", async () => {
		await withFakeChild((frame, reply, child, sessionId) => {
			if (frame.type === "prompt") {
				reply(respond(sessionId, frame, "accepted"));
				setTimeout(() => reply(respond(sessionId, frame, "settled", { seq: ++child.seq, idle: true, pending: true })), 5);
			}
			if (frame.type === "dispose") {
				reply(respond(sessionId, frame, "accepted"));
				setTimeout(() => reply(respond(sessionId, frame, "done", { ok: true })), 5);
			}
		}, async (socketPath, sessionId) => {
			const session = await connectPibridgeSession({ socketPath, sessionId, session: {}, applyLaunch: false });
			try {
				await assert.rejects(session.prompt("x"), /empty queue/);
			} finally {
				await session.dispose();
			}
		});
	});
});
