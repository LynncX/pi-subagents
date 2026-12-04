/** Client-side codec for the pi-bridge protocol (v2, registry mode).
 *
 * pi-bridge is transport-only infrastructure: a pi instance self-registers in
 * `~/.cache/pi-bridge/registry.json` and serves strict JSONL frames on its
 * socket. Any client speaking this protocol may drive it; pi-subagents is one
 * such client and owns all parent/child semantics itself.
 *
 * Frames (all carry v:2):
 *   client -> server : {"v":2,"id":"u1","type":"prompt","message":"..."}
 *   server -> client : {"v":2,"id":"u1","type":"response","success":true,"data":{...}}
 *                      {"v":2,"seq":0,"type":"hello",...}
 *                      {"v":2,"seq":7,"type":"event","requestId":"u1","event":{...}}
 *                      {"v":2,"seq":9,"type":"settled","requestId":"u1",...}
 */

export const PIBRIDGE_PROTOCOL = 2;
export const PIBRIDGE_MAX_FRAME_BYTES = 1024 * 1024;

/** Encode one request frame as a JSONL line. */
export function encodePibridgeRequest(request: { id: string; type: string } & Record<string, unknown>): string {
	return `${JSON.stringify({ v: PIBRIDGE_PROTOCOL, ...request })}\n`;
}

/** Strict JSONL frame decoder for the client side (LF framing, 1 MB cap). */
export class PibridgeFrameDecoder {
	#buffer = "";

	push(chunk: Buffer | string): Array<Record<string, unknown>> {
		this.#buffer += typeof chunk === "string" ? chunk : chunk.toString("utf-8");
		const frames: Array<Record<string, unknown>> = [];
		for (;;) {
			const newline = this.#buffer.indexOf("\n");
			const head = newline === -1 ? this.#buffer : this.#buffer.slice(0, newline);
			if (head.length >= PIBRIDGE_MAX_FRAME_BYTES) {
				// Oversized frame: drop the whole line rather than buffering without bound.
				this.#buffer = newline === -1 ? "" : this.#buffer.slice(newline + 1);
				frames.push({ type: "parse_error", reason: "frame exceeds 1MiB" });
				continue;
			}
			if (newline === -1) break;
			this.#buffer = this.#buffer.slice(newline + 1);
			const line = head.trim();
			if (!line) continue;
			try {
				const parsed = JSON.parse(line) as Record<string, unknown>;
				if (parsed.v !== PIBRIDGE_PROTOCOL || typeof parsed.type !== "string") {
					frames.push({ type: "parse_error", reason: "protocol mismatch" });
					continue;
				}
				frames.push(parsed);
			} catch {
				frames.push({ type: "parse_error", reason: "invalid JSON" });
			}
		}
		return frames;
	}
}

let requestCounter = 0;
export function newPibridgeRequestId(prefix: string): string {
	requestCounter = (requestCounter + 1) % 0xffff;
	return `${prefix}_${Date.now().toString(36)}${requestCounter.toString(36)}`;
}

export interface PibridgeInjectMessage {
	role: "user" | "assistant";
	text: string;
}
