import { randomBytes } from "node:crypto";

/**
 * pi-bridge v2 protocol: strict JSONL framing over a local Unix socket.
 *
 * Direction model: the child (a TUI/headless Pi hosting the pi-bridge extension)
 * binds the socket; the parent (pi-subagents) connects. Frames flow both ways:
 *
 *   parent -> child: launch, prompt, steer, follow-up, abort, dispose, inject, query, replay
 *   child  -> parent: ready, configured, accepted, done, event, settled, report
 *
 * Framing rules match pi-bridge v1: LF-terminated JSON records only.
 * Every parent command is answered with `accepted` (command taken) and later
 * `done` (command resolved). Prompt resolves at settled (idle + empty queue).
 * Child events carry a monotonically increasing `seq`; a reconnecting parent
 * sends `replay` with the last seen seq and the child resends newer buffered frames.
 */

export const PIBRIDGE_PROTOCOL = 2;
export const PIBRIDGE_MAX_FRAME_BYTES = 1024 * 1024;
/** Child-side event replay buffer (frames kept for a reconnecting parent). */
export const PIBRIDGE_REPLAY_BUFFER_FRAMES = 512;

export type PibridgeParentFrameType = "launch" | "prompt" | "steer" | "follow-up" | "abort" | "dispose" | "inject" | "query" | "replay";
export type PibridgeChildFrameType = "ready" | "configured" | "accepted" | "done" | "event" | "settled" | "report";

export interface PibridgeFrame {
	v: number;
	/** Socket-level session identity; present on every frame so a stale client cannot be confused with the live child. */
	sessionId?: string;
	/** Monotonically increasing sequence for child->parent frames; absent on parent->child frames. */
	seq?: number;
	/** Correlates a child response (`accepted`/`done`/`configured`) to its parent request. */
	requestId?: string;
	type: string;
	[key: string]: unknown;
}

const SAFE_ID = /^[A-Za-z0-9_-]{8,128}$/u;

export function validatePibridgeSocketId(value: unknown): string {
	if (typeof value !== "string" || !SAFE_ID.test(value)) throw new Error("pi-bridge session identity is invalid.");
	return value;
}

export function newPibridgeRequestId(prefix: string): string {
	return `${prefix}_${randomBytes(6).toString("hex")}`;
}

export function encodePibridgeFrame(frame: PibridgeFrame): Buffer {
	const data = Buffer.from(`${JSON.stringify(frame)}\n`, "utf8");
	if (data.byteLength > PIBRIDGE_MAX_FRAME_BYTES) throw new Error(`pi-bridge frame exceeds ${PIBRIDGE_MAX_FRAME_BYTES} bytes.`);
	return data;
}

export class PibridgeFrameDecoder {
	#buffer = Buffer.alloc(0);
	push(chunk: Buffer): PibridgeFrame[] {
		this.#buffer = Buffer.concat([this.#buffer, chunk]);
		const frames: PibridgeFrame[] = [];
		for (;;) {
			const newline = this.#buffer.indexOf(10);
			if ((newline < 0 ? this.#buffer.byteLength : newline) >= PIBRIDGE_MAX_FRAME_BYTES) throw new Error(`pi-bridge frame exceeds ${PIBRIDGE_MAX_FRAME_BYTES} bytes.`);
			if (newline < 0) break;
			const line = this.#buffer.subarray(0, newline);
			this.#buffer = this.#buffer.subarray(newline + 1);
			let value: unknown;
			try {
				value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(line)) as unknown;
			} catch {
				throw new Error("pi-bridge emitted malformed JSON or UTF-8.");
			}
			if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("pi-bridge frame must be an object.");
			const frame = value as PibridgeFrame;
			if (frame.v !== PIBRIDGE_PROTOCOL || typeof frame.type !== "string") throw new Error("pi-bridge protocol mismatch.");
			frames.push(frame);
		}
		return frames;
	}
	end(): void {
		if (this.#buffer.byteLength) throw new Error("pi-bridge ended with a partial frame.");
	}
}

/** Injected message block: the parent's rendered delta, pre-compacted. The child does not interpret it. */
export interface PibridgeInjectMessage {
	role: "user" | "assistant";
	text: string;
}

export function encodeInjectFrame(requestId: string, messages: readonly PibridgeInjectMessage[], header?: string): Buffer {
	return encodePibridgeFrame({ v: PIBRIDGE_PROTOCOL, type: "inject", requestId, messages: [...messages], ...(header !== undefined ? { header } : {}) });
}

/** Report frame sent by the child's communication tool; `target` is the parent alias ("super1"). */
export interface PibridgeReportFrame extends PibridgeFrame {
	type: "report";
	target: string;
	text: string;
	requestId: string;
}
