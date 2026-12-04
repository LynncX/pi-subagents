import * as fsSync from "node:fs";
import { dirname } from "node:path";
import type { ChildSession, ChildSessionFactory, ChildSessionLaunch } from "./child-session.ts";
import { loadAgentBindings, upsertAgentBinding, type AgentBinding } from "./pibridge-agents.ts";
import { readSessionEntries, readSidecarBlocks } from "./pibridge-align.ts";
import { computeAlignDelta } from "./pibridge-align.ts";
import { connectPibridgeSession, PiBridgeSession, type PibridgeInjectMessage } from "./pibridge-session.ts";
import { launchPibridgeChild } from "./pibridge-host.ts";

/**
 * Unified launch pipeline for pi-bridge children. Every dispatch is a launch:
 *   fork  (no binding)  — child starts from `--fork <parent session>` and gets a fresh binding
 *   reuse (alive)       — attach to the live socket, no launch frame
 *   revive (bound, gone) — child restarts from `--session <bound file>`; the pane title
 *                          carries `[revived]` so the silent relaunch stays visible
 *
 * The context-align delta is computed here (parent side) and delivered through
 * the transport-neutral `inject` capability; pi-bridge never learns why.
 */

export interface PibridgeDispatchInput {
	launch: ChildSessionLaunch;
	/** Parent's own session file; anchors the binding table and the fork/align source. Undefined: children without a file use an ephemeral table dir. */
	parentSessionFile?: string;
	/** Entry ids of this subagent's own reports to exclude from the align delta. */
	ownReportEntryIds?: ReadonlySet<string>;
	/** Visible (never silent) notice when alignment degrades. */
	fallbackNotice?: (message: string) => void;
}

export function pibridgeSessionDir(parentSessionFile: string | undefined): string {
	return parentSessionFile ? dirname(parentSessionFile) : process.cwd();
}

/** Deterministic socket path shared by host and factory. */
export function pibridgeSocketPathFor(sessionId: string): string {
	return `/tmp/pi-bridge-${sessionId}.sock`;
}

export function piArgsFromLaunch(launch: ChildSessionLaunch, source: { forkParent?: string; resumeFile?: string }): string[] {
	const args: string[] = [];
	if (source.forkParent) args.push("--fork", source.forkParent);
	else if (source.resumeFile) args.push("--session", source.resumeFile);
	if (launch.noSkills) args.push("--no-skills");
	if (launch.noContextFiles) args.push("--no-context-files");
	if (launch.model) args.push("--model", launch.model);
	if (launch.tools?.length) args.push("--tools", launch.tools.join(","));
	if (launch.excludeTools?.length) args.push("--exclude-tools", launch.excludeTools.join(","));
	return args;
}

export interface PibridgeDispatchResult {
	session: PiBridgeSession;
	action: "fork" | "reuse" | "revive";
	binding: AgentBinding;
}

/**
 * Report sinks: the parent session registers a delivery function for its own
 * session file; reports from its pibridge children route there. The sink owns
 * insertion timing (tool-result boundary / agent settled) via the existing
 * intercom delivery stack. Unregistered parents drop reports with a warning.
 */
const reportSinks = new Map<string, (report: { from: string; text: string }) => void>();

export function registerPibridgeReportSink(parentSessionFile: string, deliver: (report: { from: string; text: string }) => void): () => void {
	reportSinks.set(parentSessionFile, deliver);
	return () => {
		if (reportSinks.get(parentSessionFile) === deliver) reportSinks.delete(parentSessionFile);
	};
}

export function pibridgeReportSink(parentSessionFile: string | undefined): ((report: { from: string; text: string }) => void) | undefined {
	return parentSessionFile ? reportSinks.get(parentSessionFile) : undefined;
}

/** True when the parent's compress sidecar is usable for alignment; false triggers a visible re-fork fallback. */
export function pibridgeAlignAvailable(parentSessionFile: string): boolean {
	return readSidecarBlocks(parentSessionFile) !== undefined || !fsSync.existsSync(`${parentSessionFile}.acp.json`);
}


/**
 * Wrap a session's prompt so a reused/revived child first receives the parent's
 * compacted context delta, then the task. The binding's align point advances
 * only after a successful injection. Falls back visibly when the sidecar is gone.
 */
function withAlignInjection(session: PiBridgeSession, input: { parentSessionFile: string; binding: AgentBinding; agentName: string; ownReports?: ReadonlySet<string>; fallbackNotice?: (message: string) => void }): PiBridgeSession {
	const originalPrompt = session.prompt.bind(session);
	let aligned = false;
	session.prompt = async (text: string): Promise<void> => {
		if (aligned || !input.binding.alignPoint) return originalPrompt(text);
		aligned = true;
		if (!pibridgeAlignAvailable(input.parentSessionFile)) {
			input.fallbackNotice?.(`pi-bridge: billion-context sidecar missing for '${input.agentName}'s parent; alignment degraded to a stale context (re-fork the agent to reset).`);
			return originalPrompt(text);
		}
		const delta = computePibridgeAlign(input.parentSessionFile, input.binding.alignPoint.entryId, input.ownReports);
		if (delta.ok) {
			if (delta.messages.length) await session.inject(delta.messages, "align");
			input.binding.alignPoint = { entryId: delta.newPointEntryId };
		} else {
			input.fallbackNotice?.(`pi-bridge: alignment for '${input.agentName}' failed (${delta.reason}); the child keeps its last aligned context.`);
		}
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

/** Probe a bound child's socket without assuming it exists. */
export async function probePibridgeAlive(binding: AgentBinding, timeoutMs = 500): Promise<boolean> {
	if (!binding.sessionId) return false;
	const { waitForPibridgeSocket } = await import("./pibridge-host.ts");
	try {
		await waitForPibridgeSocket(pibridgeSocketPathFor(binding.sessionId), timeoutMs, 50, binding.sessionId);
		return true;
	} catch {
		return false;
	}
}

export async function dispatchPibridgeAgent(input: PibridgeDispatchInput, dependencies: { launchChild?: typeof launchPibridgeChild } = {}): Promise<PibridgeDispatchResult> {
	const launch = input.launch;
	const agentName = launch.runtime.agent ?? `pi-${launch.runtime.runId ?? "child"}`;
	const sessionDir = pibridgeSessionDir(input.parentSessionFile);
	const table = loadAgentBindings(sessionDir);
	const launchChild = dependencies.launchChild ?? launchPibridgeChild;

	// Reuse: a live process already serves the bound session.
	const bound = table.agents[agentName];
	if (bound?.sessionId && (await probePibridgeAlive(bound))) {
		const sessionId: string = bound.sessionId;
		const session = await connectPibridgeSession({ socketPath: pibridgeSocketPathFor(sessionId), sessionId, session: {}, applyLaunch: false, onReport: pibridgeReportSink(input.parentSessionFile) ? (report) => pibridgeReportSink(input.parentSessionFile)!({ from: agentName, text: report.text }) : undefined });
		const wrapped = input.parentSessionFile && bound.alignPoint ? withAlignInjection(session, { parentSessionFile: input.parentSessionFile, binding: bound, agentName, ownReports: input.ownReportEntryIds, fallbackNotice: input.fallbackNotice }) : session;
		return { session: wrapped, action: "reuse", binding: bound };
	}

	// Fork (fresh) or revive (bound but the process is gone; the session file is the agent).
	const revived = Boolean(bound);
	const source = revived ? { resumeFile: bound!.sessionFile } : { forkParent: input.parentSessionFile };
	const launched = await launchChild({ cwd: launch.cwd, agentName, revived, piArgs: piArgsFromLaunch(launch, source) });
	await launched.ready; // never connect before the child has proven its identity
	const onReport = pibridgeReportSink(input.parentSessionFile);
	const session = await connectPibridgeSession({ socketPath: launched.spec.socketPath, sessionId: launched.spec.sessionId, session: {}, applyLaunch: false, onReport: onReport ? (report) => onReport({ from: agentName, text: report.text }) : undefined });
	const binding: AgentBinding = {
		sessionFile: source.resumeFile ?? source.forkParent ?? "",
		sessionId: launched.spec.sessionId,
		// A fork is born fully aligned with the parent's current end; a revive keeps its stored point.
		alignPoint: revived ? bound!.alignPoint : input.parentSessionFile && lastEntryId(input.parentSessionFile) ? { entryId: lastEntryId(input.parentSessionFile)! } : undefined,
	};
	upsertAgentBinding(sessionDir, agentName, binding);
	const wrapped = input.parentSessionFile && binding.alignPoint && revived ? withAlignInjection(session, { parentSessionFile: input.parentSessionFile, binding, agentName, ownReports: input.ownReportEntryIds, fallbackNotice: input.fallbackNotice }) : session;
	return { session: wrapped, action: revived ? "revive" : "fork", binding };
}

/**
 * Compute the align delta for a bound agent. Degrades to a full re-fork signal
 * (alignUnavailable) when the sidecar is missing or the point cannot be honored.
 */
export function computePibridgeAlign(parentSessionFile: string, alignPointEntryId: string, ownReportEntryIds?: ReadonlySet<string>): { ok: true; messages: PibridgeInjectMessage[]; newPointEntryId: string } | { ok: false; reason: string } {
	try {
		const delta = computeAlignDelta(parentSessionFile, { entryId: alignPointEntryId }, { excludeEntryIds: ownReportEntryIds });
		return { ok: true, messages: delta.messages, newPointEntryId: delta.newPoint.entryId };
	} catch (error) {
		return { ok: false, reason: error instanceof Error ? error.message : String(error) };
	}
}

/** ChildSessionFactory over the pibridge pipeline; wired for `machine: "pibridge"` launches. */
export function createPibridgeChildSessionFactory(): ChildSessionFactory {
	const sessions = new Set<PiBridgeSession>();
	return {
		async create(launch: ChildSessionLaunch): Promise<ChildSession> {
			const result = await dispatchPibridgeAgent({ launch, parentSessionFile: launch.parentSessionFile });
			sessions.add(result.session);
			result.session.subscribe(() => {});
			return result.session;
		},
		async dispose(): Promise<void> {
			await Promise.allSettled([...sessions].map((session) => session.dispose()));
			sessions.clear();
		},
		async disposeForParent(): Promise<void> {
			await Promise.allSettled([...sessions].map((session) => session.dispose()));
			sessions.clear();
		},
	};
}

// Re-exported for the extension surface that renders child events.
