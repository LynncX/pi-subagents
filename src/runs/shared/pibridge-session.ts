import * as net from "node:net";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ChildSession, ChildSessionEvent } from "./child-session.ts";
import {
	newPibridgeRequestId,
	PibridgeFrameDecoder,
	encodePibridgeRequest,
	type PibridgeInjectMessage,
} from "./pibridge-protocol.ts";
export type { PibridgeInjectMessage } from "./pibridge-protocol.ts";

/** Client channel to one pi-bridge socket: request/response plus hello/event/settled pushes. */
export class PibridgeChannel {
	readonly socket: net.Socket;
	readonly decoder = new PibridgeFrameDecoder();
	readonly waiters = new Map<string, { resolve(value: Record<string, unknown>): void; reject(error: Error): void }>();
	readonly listeners = new Set<(frame: Record<string, unknown>) => void>();
	readonly failure: Promise<never>;
	#rejectFailure!: (error: Error) => void;
	#failed = false;
	#nextId = 0;

	constructor(socketPath: string) {
		this.failure = new Promise<never>((_resolve, reject) => { this.#rejectFailure = reject; });
		this.failure.catch(() => {});
		this.socket = net.createConnection(socketPath);
		this.socket.on("data", (chunk: Buffer) => {
			for (const frame of this.decoder.push(chunk)) {
				const id = typeof frame.id === "string" ? frame.id : undefined;
				const waiter = id ? this.waiters.get(`${frame.type}:${id}`) : undefined;
				if (frame.type === "response" && waiter) {
					this.waiters.delete(`${frame.type}:${id}`);
					if (frame.success === true) waiter.resolve((frame.data ?? {}) as Record<string, unknown>);
					else waiter.reject(new Error(String(frame.error ?? "pi-bridge command failed")));
					continue;
				}
				if (frame.type === "parse_error") continue;
				for (const listener of this.listeners) {
					try {
						listener(frame);
					} catch {
						/* a listener must not break the channel */
					}
				}
			}
		});
		this.socket.on("error", (error) => this.fail(error as Error));
		this.socket.on("close", () => { if (!this.#failed) this.fail(new Error("pi-bridge connection was lost; task state is unknown.")); });
	}

	fail(error: Error): void {
		if (this.#failed) return;
		this.#failed = true;
		this.#rejectFailure(error);
		for (const waiter of this.waiters.values()) waiter.reject(error);
		this.waiters.clear();
	}

	get failed(): boolean {
		return this.#failed;
	}

	on(listener: (frame: Record<string, unknown>) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	request(type: string, payload: Record<string, unknown> = {}, timeoutMs = 10_000, explicitId?: string): Promise<Record<string, unknown>> {
		const id = explicitId ?? `u${++this.#nextId}`;
		const waiter = { resolve: (_value: Record<string, unknown>) => {}, reject: (_error: Error) => {} };
		const promise = new Promise<Record<string, unknown>>((resolve, reject) => {
			waiter.resolve = resolve;
			waiter.reject = reject;
		});
		this.waiters.set(`response:${id}`, waiter);
		let timer: NodeJS.Timeout | undefined;
		if (timeoutMs > 0) {
			timer = setTimeout(() => {
				if (this.waiters.delete(`response:${id}`)) waiter.reject(new Error(`pi-bridge child did not answer '${type}' within ${timeoutMs}ms.`));
			}, timeoutMs);
			timer.unref?.();
		}
		this.socket.write(encodePibridgeRequest({ id, type, ...payload }));
		return promise.finally(() => {
			if (timer) clearTimeout(timer);
			this.waiters.delete(`response:${id}`);
		});
	}

	close(): void {
		this.socket.destroy();
	}
}

/**
 * A pi-bridge-driven child Pi. The child owns its session lifecycle (fork or
 * revive source); this session drives it over the generic protocol and adds
 * only pi-subagents' own semantics (alignment via inject, no child->parent
 * report path — intercom remains the messaging channel).
 */
export class PiBridgeSession implements ChildSession {
	readonly #listeners = new Set<(event: ChildSessionEvent) => void>();
	#messages: AgentMessage[] = [];
	readonly bridge: PibridgeChannel;
	readonly sessionId: string;
	readonly runtime: ChildSessionLaunch["runtime"];
	readonly modelId: string | undefined;
	readonly sessionFile: string | undefined;
	#disposed = false;
	#settledWaiters = new Map<string, { resolve(): void; reject(error: Error): void }>();

	constructor(channel: PibridgeChannel, options: { runtime: ChildSessionLaunch["runtime"]; hello: Record<string, unknown> }) {
		this.bridge = channel;
		this.runtime = options.runtime;
		channel.on((frame) => this.#frame(frame));
		this.sessionId = String(options.hello.sessionId ?? "");
		this.sessionFile = typeof options.hello.sessionFile === "string" ? options.hello.sessionFile : undefined;
		this.modelId = typeof options.hello.model === "string" ? options.hello.model : undefined;
	}

	#frame(frame: Record<string, unknown>): void {
		const seq = typeof frame.seq === "number" ? frame.seq : undefined;
		void seq;
		const type = frame.type;
		if (type === "event") {
			const event = frame.event as Record<string, unknown> | undefined;
			if (event && typeof event.type === "string") {
				if (event.type === "message_end") {
					const message = event.message as AgentMessage | undefined;
					if (message && !this.#messages.includes(message)) this.#messages.push(message);
				}
				for (const listener of this.#listeners) listener({ type: event.type, ...event });
			}
			return;
		}
		if (type === "settled") {
			const requestId = typeof frame.requestId === "string" ? frame.requestId : undefined;
			const finalAssistant = frame.finalAssistant as AgentMessage | undefined;
			if (finalAssistant && !this.#messages.includes(finalAssistant)) this.#messages.push(finalAssistant);
			if (requestId) {
				const waiter = this.#settledWaiters.get(requestId);
				if (waiter) {
					this.#settledWaiters.delete(requestId);
					waiter.resolve();
				}
			}
			for (const listener of this.#listeners) listener({ type: "settled", ...frame });
		}
	}

	subscribe(listener: (event: ChildSessionEvent) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** Begin live event delivery; resolves with the journal head. */
	async startEvents(): Promise<number> {
		const result = await this.bridge.request("subscribe", { since: 0 }, 10_000);
		return typeof result.head === "number" ? result.head : 0;
	}

	async prompt(text: string): Promise<void> {
		// The server keys the run's settled frame to the prompt request's own id.
		const requestId = newPibridgeRequestId("run");
		const settled = this.#awaitSettled(requestId);
		try {
			await this.bridge.request("prompt", { message: text }, 10_000, requestId);
		} catch (error) {
			this.#settledWaiters.delete(requestId);
			throw error;
		}
		await settled;
	}

	async steer(text: string): Promise<void> {
		// The generic protocol has no steering delivery mode; a queued prompt is the neutral form.
		await this.bridge.request("prompt", { message: text }, 10_000);
	}

	async followUp(text: string): Promise<void> {
		await this.steer(text);
	}

	async abort(): Promise<void> {
		await this.bridge.request("abort", {}, 10_000);
	}

	async inject(messages: readonly PibridgeInjectMessage[]): Promise<void> {
		await this.bridge.request("inject", { messages: [...messages] }, 10_000);
	}

	/** Detach: the child keeps running (a named agent's lifetime is its session's, not the connection's). */
	async dispose(): Promise<void> {
		if (this.#disposed) return;
		this.#disposed = true;
		for (const [, waiter] of this.#settledWaiters) waiter.reject(new Error("pi-bridge session disposed before settling."));
		this.#settledWaiters.clear();
		try {
			await this.bridge.request("unsubscribe", {}, 5_000);
		} catch {
			/* the child may already be gone */
		}
		this.bridge.close();
	}

	async #awaitSettled(requestId: string, timeoutMs = 0): Promise<void> {
		const waiter = { resolve: () => {}, reject: (_error: Error) => {} };
		const promise = new Promise<void>((resolve, reject) => {
			waiter.resolve = resolve;
			waiter.reject = reject;
		});
		this.#settledWaiters.set(requestId, waiter);
		let timer: NodeJS.Timeout | undefined;
		if (timeoutMs > 0) {
			timer = setTimeout(() => {
				if (this.#settledWaiters.delete(requestId)) waiter.reject(new Error(`pi-bridge run ${requestId} did not settle within ${timeoutMs}ms.`));
			}, timeoutMs);
			timer.unref?.();
		}
		return promise.finally(() => {
			if (timer) clearTimeout(timer);
			this.#settledWaiters.delete(requestId);
		});
	}

	get messages(): readonly AgentMessage[] {
		return this.#messages;
	}

	hasQueuedMessages(): boolean {
		return false;
	}
}

import type { ChildSessionLaunch } from "./child-session.ts";

export interface PibridgeConnectOptions {
	socketPath: string;
	runtime: ChildSessionLaunch["runtime"];
}

/** Connect, learn identity from the hello frame, and start the event subscription. */
export async function connectPibridgeSession(options: PibridgeConnectOptions): Promise<PiBridgeSession> {
	const channel = new PibridgeChannel(options.socketPath);
	try {
		const hello = await new Promise<Record<string, unknown>>((resolve, reject) => {
			const off = channel.on((frame) => {
				if (frame.type === "hello") {
					off();
					resolve(frame);
				}
			});
			channel.failure.catch((error: Error) => {
				off();
				reject(error);
			});
			setTimeout(() => {
				off();
				reject(new Error("pi-bridge handshake timed out."));
			}, 10_000).unref?.();
		});
		const session = new PiBridgeSession(channel, { runtime: options.runtime, hello });
		await session.startEvents();
		return session;
	} catch (error) {
		channel.close();
		throw error;
	}
}
