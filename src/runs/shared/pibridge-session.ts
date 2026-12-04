import * as net from "node:net";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ChildSession, ChildSessionEvent, ChildSessionLaunch } from "./child-session.ts";
import {
	encodePibridgeFrame,
	newPibridgeRequestId,
	PIBRIDGE_PROTOCOL,
	PibridgeFrameDecoder,
	validatePibridgeSocketId,
	type PibridgeFrame,
	type PibridgeInjectMessage,
	type PibridgeReportFrame,
} from "./pibridge-protocol.ts";
export type { PibridgeInjectMessage } from "./pibridge-protocol.ts";

/** JSONL command/event channel to a child's pi-bridge socket. Single parent client. */
export class PibridgeChannel {
	readonly socket: net.Socket;
	readonly decoder = new PibridgeFrameDecoder();
	readonly listeners = new Set<(frame: PibridgeFrame) => void>();
	readonly waiters = new Map<string, { resolve(frame: PibridgeFrame): void; reject(error: Error): void }>();
	readonly frames: PibridgeFrame[] = [];
	readonly failure: Promise<never>;
	#rejectFailure!: (error: Error) => void;
	#failed = false;
	#adopted = false;
	readonly socketPath: string;
	readonly sessionId: string;
	constructor(socketPath: string, sessionId: string) {
		this.socketPath = socketPath;
		this.sessionId = sessionId;
		this.failure = new Promise<never>((_resolve, reject) => { this.#rejectFailure = reject; });
		this.failure.catch(() => {});
		this.socket = net.createConnection(socketPath);
		this.socket.on("data", (chunk: Buffer) => {
			try {
				for (const frame of this.decoder.push(chunk)) {
					if (frame.sessionId !== sessionId) throw new Error("pi-bridge session identity mismatch.");
					if (!this.#adopted) {
						this.frames.push(frame);
						if (this.frames.length > 1024) throw new Error("pi-bridge replay queue exceeded its bound.");
					}
					const key = typeof frame.requestId === "string" ? `${frame.type}:${frame.requestId}` : "";
					const waiter = this.waiters.get(key);
					if (waiter) {
						this.waiters.delete(key);
						waiter.resolve(frame);
					}
					for (const listener of this.listeners) listener(frame);
				}
			} catch (error) {
				this.fail(error as Error);
			}
		});
		this.socket.on("error", (error) => this.fail(error));
		this.socket.on("close", () => { if (!this.#failed) this.fail(new Error("pi-bridge connection was lost; task state is unknown.")); });
	}

	fail(error: Error): void {
		if (this.#failed) return;
		this.#failed = true;
		this.#rejectFailure(error);
		for (const waiter of this.waiters.values()) waiter.reject(error);
		this.waiters.clear();
	}

	get failed(): boolean { return this.#failed; }

	adopt(listener: (frame: PibridgeFrame) => void): PibridgeFrame[] {
		this.#adopted = true;
		this.listeners.add(listener);
		return this.frames.splice(0);
	}

	wait(type: string, requestId: string): Promise<PibridgeFrame> {
		return new Promise((resolve, reject) => this.waiters.set(`${type}:${requestId}`, { resolve, reject }));
	}

	send(frame: PibridgeFrame): void {
		this.socket.write(encodePibridgeFrame(frame));
	}

	/** Send a command; resolves with its `done` frame. `timeoutMs` bounds the child's silence (0: unbounded, prompt only). */
	command(type: string, requestId: string, payload: Record<string, unknown>, options: { timeoutMs?: number; acceptedOnly?: boolean } = {}): Promise<PibridgeFrame> {
		const accepted = this.wait("accepted", requestId);
		// Register both waiters before sending: the child may answer accepted+done in one TCP chunk.
		const done = this.wait("done", requestId);
		done.catch(() => {}); // the rejection surfaces through `result` (or the settled path); never leave a waiter unhandled.
		const result = options.acceptedOnly ? accepted : accepted.then(() => done);
		this.send({ v: PIBRIDGE_PROTOCOL, sessionId: this.sessionId, type, requestId, ...payload });
		const timeoutMs = options.timeoutMs ?? (options.acceptedOnly ? 10_000 : 10_000);
		if (timeoutMs > 0) {
			let timerId: NodeJS.Timeout | undefined;
			const timer = new Promise<never>((_resolve, reject) => { timerId = setTimeout(() => reject(new Error(`pi-bridge child did not answer '${type}' within ${timeoutMs}ms.`)), timeoutMs); timerId?.unref?.(); });
			timer.catch(() => {});
			return Promise.race([result, timer]).finally(() => { if (timerId) clearTimeout(timerId); });
		}
		return result;
	}

	close(): void {
		this.socket.destroy();
	}
}

export interface PibridgeLaunchOptions {
	socketPath: string;
	sessionId: string;
	/** Session declaration applied by the child's pi-bridge extension. */
	session: Record<string, unknown>;
	/** Labels only: pane title and the parent's binding table; the child does not interpret these. */
	agent?: { name: string; description?: string };
	timeoutMs?: number;
}

/** Wait for the child's `ready` handshake frame. */
export async function waitForReadyPibridgeFrame(channel: PibridgeChannel, timeoutMs: number): Promise<PibridgeFrame> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("pi-bridge handshake timed out.")), timeoutMs);
		const listener = (frame: PibridgeFrame) => {
			if (frame.type !== "ready") return;
			clearTimeout(timer);
			channel.listeners.delete(listener);
			resolve(frame);
		};
		channel.listeners.add(listener);
	});
}

/**
 * A child Pi hosted behind its pi-bridge extension. The child owns its session
 * lifecycle (fork source, revive source); this session only drives it.
 */
export class PiBridgeSession implements ChildSession {
	readonly #listeners = new Set<(event: ChildSessionEvent) => void>();
	#messages: AgentMessage[] = [];
	#disposed = false;
	readonly #operations = new Map<string, { resolve(): void; reject(error: Error): void; settled: boolean }>();
	readonly bridge: PibridgeChannel;
	readonly sessionId: string;
	readonly runtime: ChildSessionLaunch["runtime"];
	readonly #onReport?: ((report: { target: string; text: string; session: PiBridgeSession }) => void) | undefined;
	#lastSeq = 0;
	readonly modelId: string | undefined;

	constructor(channel: PibridgeChannel, options: { runtime: ChildSessionLaunch["runtime"]; onReport?: (report: { target: string; text: string; session: PiBridgeSession }) => void; model?: string }) {
		this.bridge = channel;
		this.sessionId = channel.sessionId;
		this.runtime = options.runtime;
		this.#onReport = options.onReport;
		this.modelId = options.model;
		channel.adopt((frame) => this.#frame(frame));
	}

	#frame(frame: PibridgeFrame): void {
		if (typeof frame.seq === "number") {
			if (frame.seq <= this.#lastSeq) return;
			this.#lastSeq = frame.seq;
		}
		if (frame.type === "report") {
			const report = frame as PibridgeReportFrame;
			this.bridge.send({ v: PIBRIDGE_PROTOCOL, sessionId: this.sessionId, type: "done", requestId: report.requestId, ok: true });
			this.#onReport?.({ target: report.target, text: report.text, session: this });
			return;
		}
		if (frame.type === "event" && frame.event && typeof frame.event === "object") {
			const event = frame.event as ChildSessionEvent;
			const message = event.message as AgentMessage | undefined;
			if (event.type === "message_end" && message) this.#messages.push(message);
			for (const listener of this.#listeners) listener(event);
			return;
		}
		if (frame.type === "settled" && typeof frame.requestId === "string") {
			if (frame.finalAssistant && typeof frame.finalAssistant === "object" && !this.#messages.includes(frame.finalAssistant as AgentMessage)) this.#messages.push(frame.finalAssistant as AgentMessage);
			const operation = this.#operations.get(frame.requestId);
			if (operation && !operation.settled) {
				operation.settled = true;
				if (frame.idle === true && frame.pending === false) operation.resolve();
				else operation.reject(new Error("pi-bridge child did not settle with an empty queue."));
			}
			for (const listener of this.#listeners) listener({ type: "agent_settled" });
		}
	}

	async #operation(operation: "prompt", text: string): Promise<void>;
	async #operation(operation: "steer" | "follow-up" | "abort" | "dispose" | "inject", text?: string, messages?: readonly PibridgeInjectMessage[], header?: string): Promise<void>;
	async #operation(operation: string, text?: string, messages?: readonly PibridgeInjectMessage[], header?: string): Promise<void> {
		const requestId = newPibridgeRequestId(operation.replace(/-/g, "_"));
		let completion: Promise<void> = Promise.resolve();
		if (operation === "prompt") completion = new Promise<void>((resolve, reject) => this.#operations.set(requestId, { resolve, reject, settled: false }));
		try {
			const done = await Promise.race([this.bridge.command(operation, requestId, {
				...(text !== undefined ? { text } : {}),
				...(messages !== undefined ? { messages } : {}),
				...(header !== undefined ? { header } : {}),
			}, { acceptedOnly: operation === "prompt" }), this.bridge.failure]);
			if (done.ok === false) throw new Error(typeof done.error === "string" ? done.error : `pi-bridge child rejected '${operation}'.`);
			await completion;
		} catch (error) {
			const pending = this.#operations.get(requestId);
			if (pending) pending.settled = true;
			throw error;
		} finally {
			if (operation === "prompt") this.#operations.delete(requestId);
		}
	}

	subscribe(listener: (event: ChildSessionEvent) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	prompt(text: string): Promise<void> { return this.#operation("prompt", text); }
	steer(text: string): Promise<void> { return this.#operation("steer", text); }
	followUp(text: string): Promise<void> { return this.#operation("follow-up", text); }
	abort(): Promise<void> { return this.#operation("abort"); }
	inject(messages: readonly PibridgeInjectMessage[], header?: string): Promise<void> { return this.#operation("inject", undefined, messages, header); }

	async dispose(): Promise<void> {
		if (this.#disposed) return;
		this.#disposed = true;
		try {
			await Promise.race([this.bridge.command("dispose", newPibridgeRequestId("dispose"), {}), this.bridge.failure]);
		} catch {
			/* child already gone */
		}
		this.bridge.close();
	}

	get messages(): readonly AgentMessage[] { return this.#messages; }
	get sessionFile(): string | undefined { return undefined; }
	get lastSeq(): number { return this.#lastSeq; }

	/** Ask the child to resend buffered child->parent frames after `since` (reconnect path). */
	requestReplay(since: number): void {
		this.bridge.send({ v: PIBRIDGE_PROTOCOL, sessionId: this.sessionId, type: "replay", since });
	}
}

/** Connect to a live child socket and build a session around it (revive path skips launch). */
export async function connectPibridgeSession(options: PibridgeLaunchOptions & { onReport?: (report: { target: string; text: string; session: PiBridgeSession }) => void; applyLaunch?: boolean }): Promise<PiBridgeSession> {
	validatePibridgeSocketId(options.sessionId);
	const channel = new PibridgeChannel(options.socketPath, options.sessionId);
	try {
		const ready = await Promise.race([waitForReadyPibridgeFrame(channel, options.timeoutMs ?? 8_000), channel.failure]);
		const session = new PiBridgeSession(channel, { runtime: options.session as unknown as ChildSessionLaunch["runtime"], onReport: options.onReport, ...(typeof ready.model === "string" ? { model: ready.model } : {}) });
		if (options.applyLaunch !== false) {
			const requestId = newPibridgeRequestId("launch");
			await Promise.race([channel.command("launch", requestId, { session: options.session, ...(options.agent ? { agent: options.agent } : {}) }), channel.failure]);
		}
		return session;
	} catch (error) {
		channel.close();
		throw error;
	}
}
