import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { BridgeClient, BridgeSessionHandle, type BridgeRegistryEntry, type BridgeTargetRef } from "pi-bridge/client";
import type { ChildSession, ChildSessionEvent } from "./child-session.ts";
import type { ChildSessionLaunch } from "./child-session.ts";

export interface PibridgeInjectMessage {
	role: "user" | "assistant";
	text: string;
}

/**
 * A pi-bridge-driven child Pi. Transport (socket, framing, request matching,
 * settled correlation) lives entirely in pi-bridge's in-process client; this
 * class adds pi-subagents' endpoint semantics: event collection, queued steer,
 * and detach-on-dispose (a named agent's lifetime is its session's, not the
 * connection's). There is no child->parent report path here — intercom remains
 * the messaging channel.
 */
export class PiBridgeSession implements ChildSession {
	readonly #listeners = new Set<(event: ChildSessionEvent) => void>();
	#messages: AgentMessage[] = [];
	readonly handle: BridgeSessionHandle;
	readonly entry: BridgeRegistryEntry;
	readonly sessionId: string;
	readonly runtime: ChildSessionLaunch["runtime"];
	readonly modelId: string | undefined;
	readonly sessionFile: string | undefined;
	#disposed = false;
	#offFrame: () => void;

	constructor(handle: BridgeSessionHandle, options: { runtime: ChildSessionLaunch["runtime"]; entry: BridgeRegistryEntry }) {
		this.handle = handle;
		this.entry = options.entry;
		this.runtime = options.runtime;
		this.sessionId = typeof options.entry.sessionId === "string" ? options.entry.sessionId : "";
		this.sessionFile = typeof options.entry.sessionFile === "string" ? options.entry.sessionFile : undefined;
		this.modelId = undefined;
		this.#offFrame = handle.remote.addListener((frame) => this.#frame(frame));
	}

	#frame(frame: { type?: unknown; event?: unknown; requestId?: unknown; finalAssistant?: unknown }): void {
		const type = frame.type;
		if (type === "event") {
			const event = frame.event as Record<string, unknown> | undefined;
			if (event && typeof event.type === "string") {
				if (event.type === "message_end") {
					const message = event.message as AgentMessage | undefined;
					if (message && !this.#messages.includes(message)) this.#messages.push(message);
				}
				for (const listener of this.#listeners) listener({ type: event.type, ...(event as Record<string, unknown>) });
			}
			return;
		}
		if (type === "settled") {
			const finalAssistant = frame.finalAssistant as AgentMessage | undefined;
			if (finalAssistant && !this.#messages.includes(finalAssistant)) this.#messages.push(finalAssistant);
			for (const listener of this.#listeners) listener({ type: "settled", ...(frame as Record<string, unknown>) });
		}
	}

	subscribe(listener: (event: ChildSessionEvent) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** Begin live event delivery; resolves with the journal head. */
	async startEvents(): Promise<number> {
		const result = await this.handle.request("subscribe", { since: 0 }, 10_000);
		return typeof result.head === "number" ? result.head : 0;
	}

	async prompt(text: string): Promise<void> {
		// The handle keys the run's settled frame to the prompt request's own id.
		await this.handle.prompt(text);
	}

	async steer(text: string): Promise<void> {
		// The generic protocol has no steering delivery mode; a queued prompt is the neutral form.
		await this.handle.request("prompt", { message: text });
	}

	async followUp(text: string): Promise<void> {
		await this.steer(text);
	}

	async abort(): Promise<void> {
		await this.handle.abort();
	}

	async inject(messages: readonly PibridgeInjectMessage[]): Promise<void> {
		await this.handle.inject([...messages]);
	}

	/** Detach: the child keeps running (a named agent's lifetime is its session's, not the connection's). */
	async dispose(): Promise<void> {
		if (this.#disposed) return;
		this.#disposed = true;
		this.#offFrame();
		await this.handle.remote.unsubscribe();
		this.handle.close();
	}

	get messages(): readonly AgentMessage[] {
		return this.#messages;
	}

	hasQueuedMessages(): boolean {
		return false;
	}
}

export interface PibridgeConnectOptions {
	client: BridgeClient;
	target: BridgeTargetRef;
	runtime: ChildSessionLaunch["runtime"];
}

/** Resolve the target through the registry, connect, and start the event subscription. */
export async function connectPibridgeSession(options: PibridgeConnectOptions): Promise<PiBridgeSession> {
	const { handle, entry } = options.client.session(options.target);
	const session = new PiBridgeSession(handle, { runtime: options.runtime, entry });
	await session.startEvents();
	return session;
}
