import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Named-agent binding table: the parent-side registry that makes a subagent's
 * lifetime equal to its session's lifetime, not its process's lifetime.
 *
 * One JSON file per parent session directory:
 *   { "agents": { "<name>": { sessionFile, alignPoint?, description? } } }
 *
 * The launcher branches on it:
 *   - no binding            -> fork-launch a new child + write binding
 *   - bound, process alive  -> reuse the live socket
 *   - bound, process gone   -> revive from the bound session file
 */

const AGENT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;

export interface AgentBinding {
	/** Absolute path of the child's own session file; the revive source. */
	sessionFile: string;
	/** The child's pi-bridge socket session id; derives the deterministic socket path (`<tmpdir>/pi-bridge-<id>.sock`). */
	sessionId?: string;
	/** Human-facing label; never sent to the child model. */
	description?: string;
	/** Parent-side context-alignment cursor: the raw parent session entry id up to which the child mirrors the parent. */
	alignPoint?: { entryId: string };
}

export interface AgentBindingTable {
	agents: Record<string, AgentBinding>;
}

export function validateAgentName(name: string): string {
	if (!AGENT_NAME.test(name)) throw new Error(`Agent name '${name}' must match ${AGENT_NAME.source}.`);
	return name;
}

export function agentBindingPath(sessionDir: string): string {
	return path.join(sessionDir, "pibridge-agents.json");
}

export function loadAgentBindings(sessionDir: string): AgentBindingTable {
	const file = agentBindingPath(sessionDir);
	let raw: unknown;
	try {
		raw = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
	} catch {
		return { agents: {} };
	}
	if (!raw || typeof raw !== "object" || Array.isArray(raw) || typeof (raw as AgentBindingTable).agents !== "object") return { agents: {} };
	return raw as AgentBindingTable;
}

export function saveAgentBindings(sessionDir: string, table: AgentBindingTable): void {
	fs.mkdirSync(sessionDir, { recursive: true });
	const file = agentBindingPath(sessionDir);
	const tmp = `${file}.tmp`;
	fs.writeFileSync(tmp, `${JSON.stringify(table, null, "\t")}\n`);
	fs.renameSync(tmp, file);
}

/** Read-modify-write one binding; returns the previous binding (undefined: first dispatch). */
export function upsertAgentBinding(sessionDir: string, name: string, binding: AgentBinding): AgentBinding | undefined {
	validateAgentName(name);
	const table = loadAgentBindings(sessionDir);
	const previous = table.agents[name];
	table.agents[name] = binding;
	saveAgentBindings(sessionDir, table);
	return previous;
}

export type ResolveAgentDecision =
	| { action: "fork"; previous?: AgentBinding }
	| { action: "revive"; binding: AgentBinding }
	| { action: "reuse"; binding: AgentBinding };

/**
 * Pure launcher branch logic. `alive` reports whether a live pi-bridge process
 * currently serves the bound session; the caller owns that lookup.
 */
export function resolveAgentAction(table: AgentBindingTable, name: string, alive: (binding: AgentBinding) => boolean): ResolveAgentDecision {
	validateAgentName(name);
	const binding = table.agents[name];
	if (!binding) return { action: "fork" };
	return alive(binding) ? { action: "reuse", binding } : { action: "revive", binding };
}
