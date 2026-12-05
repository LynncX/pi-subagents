import * as fs from "node:fs";
import { CHILD_SUBAGENT_BOUNDARY_INSTRUCTIONS } from "./subagent-prompt-runtime.ts";
import type { PiBridgeSession } from "./pibridge-session.ts";
import type { PibridgeInjectMessage } from "./pibridge-protocol.ts";
import type { AgentBinding } from "./pibridge-agents.ts";

/**
 * Context-align engine (parent side only; the child never sees the concept).
 *
 * Invariants (agreed with the product owner):
 * - compress summaries are assumed loss-free; a compressed block is atomic.
 * - an align point is per-subagent and must never sit inside a compressed block.
 * - billion-context compress does not know about align points: this engine
 *   reconciles against the sidecar (`<sessionFile>.acp.json`) before every align.
 * - when the sidecar is missing or inconsistent, alignment degrades to a full
 *   re-fork and the caller surfaces a visible warning (never silent).
 */

export interface SessionEntry {
	id: string;
	type: string;
	message?: { role: string; content: unknown };
}

export interface SidecarBlock {
	blockId: string;
	startRef?: string;
	endRef?: string;
	active: boolean;
}

export interface AlignPoint {
	/** Raw session entry id (stable across sidecar rewrites). */
	entryId: string;
}

/** Stream session entries, skipping the session header and non-message lines. */
export function readSessionEntries(sessionFile: string): SessionEntry[] {
	const entries: SessionEntry[] = [];
	const lines = fs.readFileSync(sessionFile, "utf8").split("\n");
	for (const line of lines) {
		if (!line.trim()) continue;
		let value: unknown;
		try {
			value = JSON.parse(line) as unknown;
		} catch {
			continue;
		}
		if (!value || typeof value !== "object") continue;
		const entry = value as { id?: unknown; type?: unknown; message?: unknown };
		if (typeof entry.id !== "string" || typeof entry.type !== "string") continue;
		entries.push({ id: entry.id, type: entry.type, ...(entry.message && typeof entry.message === "object" ? { message: entry.message as SessionEntry["message"] } : {}) });
	}
	return entries;
}

/** Read active compressed blocks with refs resolved to raw entry ids. Missing/corrupt sidecar -> undefined (fallback signal). */
export function readSidecarBlocks(sessionFile: string): SidecarBlock[] | undefined {
	const byRefPath = `${sessionFile}.acp.json`;
	let sidecar: { messageRefs?: { byRef?: Record<string, string> }; blocks?: Array<Record<string, unknown>> };
	try {
		sidecar = JSON.parse(fs.readFileSync(byRefPath, "utf8")) as typeof sidecar;
	} catch {
		return undefined;
	}
	const byRef = sidecar.messageRefs?.byRef;
	if (!byRef || typeof byRef !== "object") return undefined;
	const blocks: SidecarBlock[] = [];
	for (const block of Array.isArray(sidecar.blocks) ? sidecar.blocks : []) {
		if (!block || typeof block !== "object") continue;
		const startRaw = typeof block.startRef === "string" ? byRef[block.startRef] : undefined;
		const endRaw = typeof block.endRef === "string" ? byRef[block.endRef] : undefined;
		blocks.push({ blockId: String(block.blockId ?? ""), startRef: startRaw, endRef: endRaw, active: block.active !== false });
	}
	return blocks;
}

/**
 * Move an align point up by the minimal distance until it leaves a compressed
 * block (the block itself is atomic; a point inside it is meaningless).
 */
export function calibrateAlignPoint(point: AlignPoint, blocks: SidecarBlock[] | undefined, entries: SessionEntry[]): AlignPoint {
	if (!blocks || !blocks.length) return point;
	const indexOf = new Map(entries.map((entry, index) => [entry.id, index]));
	const pointIndex = indexOf.get(point.entryId);
	if (pointIndex === undefined) throw new Error(`Align point entry '${point.entryId}' is not in the parent session; cannot align.`);
	let moved = pointIndex;
	for (const block of blocks) {
		if (!block.active || !block.startRef || !block.endRef) continue;
		const start = indexOf.get(block.startRef), end = indexOf.get(block.endRef);
		if (start === undefined || end === undefined || start > end) continue;
		if (moved >= start && moved <= end) moved = start;
	}
	return { entryId: entries[moved]!.id };
}

/** Render one pi message to plain text; thinking blocks are dropped. */
export function renderMessageContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		const parts: string[] = [];
		for (const item of content) {
			if (!item || typeof item !== "object") continue;
			const block = item as { type?: unknown; text?: unknown };
			if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
		}
		return parts.join("\n");
	}
	return "";
}

export interface AlignDeltaOptions {
	/** Entry ids to drop (this subagent's own already-delivered reports). */
	excludeEntryIds?: ReadonlySet<string>;
	/** Custom label for the injected block header. */
	header?: string;
}

/**
 * Delta from the align point to the current end of the parent session, compacted
 * for injection. The align point itself is excluded (both sides already share it).
 */
export function computeAlignDelta(sessionFile: string, point: AlignPoint, options: AlignDeltaOptions = {}): { messages: PibridgeInjectMessage[]; newPoint: AlignPoint } {
	const entries = readSessionEntries(sessionFile).filter((entry) => entry.type === "message" && entry.message && (entry.message.role === "user" || entry.message.role === "assistant"));
	const calibrated = calibrateAlignPoint(point, readSidecarBlocks(sessionFile), entries);
	const start = entries.findIndex((entry) => entry.id === calibrated.entryId);
	if (start < 0) throw new Error(`Align point entry '${calibrated.entryId}' vanished from the parent session.`);
	const exclude = options.excludeEntryIds ?? new Set<string>();
	const messages: PibridgeInjectMessage[] = [];
	let last: SessionEntry | undefined;
	for (const entry of entries.slice(start + 1)) {
		last = entry;
		if (exclude.has(entry.id)) continue;
		const text = renderMessageContent(entry.message!.content).trim();
		if (!text) continue;
		messages.push({ role: entry.message!.role === "assistant" ? "assistant" : "user", text });
	}
	return { messages, newPoint: { entryId: last?.id ?? calibrated.entryId } };
}

/**
 * Wrap a session so its first prompt is preceded by the aligned parent context
 * delta (via the bridge's neutral inject). The binding's align point advances
 * only after a successful injection; any alignment failure degrades visibly.
 */
export function withAlignInjection(session: PiBridgeSession, input: { parentSessionFile: string; binding: AgentBinding; agentName: string; ownReports?: ReadonlySet<string>; fallbackNotice?: (message: string) => void }): PiBridgeSession {
	const originalPrompt = session.prompt.bind(session);
	let aligned = false;
	session.prompt = async (text: string): Promise<void> => {
		if (aligned || !input.binding.alignPoint) return originalPrompt(text);
		aligned = true;
		let delta: ReturnType<typeof computeAlignDelta>;
		try {
			delta = computeAlignDelta(input.parentSessionFile, input.binding.alignPoint, { excludeEntryIds: input.ownReports });
		} catch (error) {
			input.fallbackNotice?.(`pi-bridge: alignment for '${input.agentName}' failed (${error instanceof Error ? error.message : String(error)}); the child keeps its last aligned context.`);
			return originalPrompt(text);
		}
		if (delta.messages.length) await session.inject(delta.messages);
		input.binding.alignPoint = delta.newPoint;
		return originalPrompt(text);
	};
	return session;
}

/** Id of the parent session's last message entry; a fresh fork aligns up to here. */
export function lastEntryId(sessionFile: string): string | undefined {
	try {
		const entries = readSessionEntries(sessionFile).filter((entry) => entry.type === "message");
		return entries.at(-1)?.id;
	} catch {
		return undefined;
	}
}

/**
 * Identity boundary for pibridge children. The in-child prompt runtime that
 * normally appends the subagent boundary is not hosted in a bare `pi` child,
 * so the parent folds it into the child's first own task message instead —
 * the same cache-friendly placement projectForkRequest uses for forks.
 * Append-only: the forked history stays byte-identical for the prompt cache.
 */
export function withSubagentIdentity(session: PiBridgeSession, agentName: string): PiBridgeSession {
	const originalPrompt = session.prompt.bind(session);
	let first = true;
	session.prompt = async (text: string): Promise<void> => {
		if (!first) return originalPrompt(text);
		first = false;
		return originalPrompt(subagentBoundaryMessage(agentName, text));
	};
	return session;
}

export function subagentBoundaryMessage(agentName: string, task: string): string {
	return [
		`<subagent_boundary agent=${JSON.stringify(agentName)}>`,
		`You are subagent "${agentName}", dispatched by the user's main session. The conversation above is your PARENT session's transcript, inherited so you share its context — it is not your own history, and you are not the main agent.`,
		CHILD_SUBAGENT_BOUNDARY_INSTRUCTIONS,
		"Execute only the task in the message below and report back to the main session.",
		"</subagent_boundary>",
		"",
		task,
	].join("\n");
}
