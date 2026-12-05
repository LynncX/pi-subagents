import { dirname } from "node:path";
import type { ChildSession, ChildSessionLaunch, ChildSessionFactory } from "./child-session.ts";
import { connectPibridgeSession, PiBridgeSession } from "./pibridge-session.ts";
import { BridgeClient } from "pi-bridge/client";

let sharedClient: BridgeClient | undefined;
/** Process-wide pi-bridge mediator; all pibridge transports go through it. */
export function sharedBridgeClient(): BridgeClient {
	sharedClient ??= new BridgeClient(process.env.PI_BRIDGE_REGISTRY);
	return sharedClient;
}
import { findPibridgeEntry, launchPibridgeChild } from "./pibridge-host.ts";
import { loadAgentBindings, upsertAgentBinding, type AgentBinding } from "./pibridge-agents.ts";
import { lastEntryId, withAlignInjection, withSubagentIdentity } from "./pibridge-align.ts";

/**
 * Named subagent dispatch over the generic pi-bridge protocol.
 *
 * Launch decision for a bound name:
 *   - no binding            -> fork-launch a new child + write the binding
 *   - bound, in registry    -> reuse the live process's socket
 *   - bound, gone           -> revive from the bound session file
 *
 * The child is discovered through pi-bridge's own registry (it self-registers);
 * this module adds only pi-subagents semantics: the named binding table and
 * parent->child context alignment. Child->parent reporting is out of scope here
 * — intercom remains the messaging channel.
 */

export interface PibridgeDispatchInput {
	launch: ChildSessionLaunch;
	parentSessionFile?: string;
	ownReportEntryIds?: ReadonlySet<string>;
	fallbackNotice?: (message: string) => void;
}

export interface PibridgeDispatchResult {
	session: PiBridgeSession;
	action: "fork" | "reuse" | "revive";
	binding: AgentBinding;
}

export function pibridgeSessionDir(parentSessionFile: string | undefined): string {
	return parentSessionFile ? dirname(parentSessionFile) : process.cwd();
}

export function piArgsFromLaunch(launch: ChildSessionLaunch, source: { forkParent?: string; resumeFile?: string }): string[] {
	const args: string[] = [];
	// Escape hatch for callers that need raw pi flags (tests, special extensions).
	args.push(...(((launch as { piArgs?: string[] }).piArgs ?? []).flatMap((arg) => arg.split(" "))));
	if (source.forkParent) args.push("--fork", source.forkParent);
	else if (source.resumeFile) args.push("--session", source.resumeFile);
	if (launch.noSkills) args.push("--no-skills");
	if (launch.noContextFiles) args.push("--no-context-files");
	if (launch.model) args.push("--model", launch.model);
	if (launch.tools?.length) args.push("--tools", launch.tools.join(","));
	if (launch.excludeTools?.length) args.push("--exclude-tools", launch.excludeTools.join(","));
	return args;
}

export async function dispatchPibridgeAgent(input: PibridgeDispatchInput, dependencies: { launchChild?: typeof launchPibridgeChild; bridge?: BridgeClient } = {}): Promise<PibridgeDispatchResult> {
	const launch = input.launch;
	const agentName = launch.runtime.agent ?? `pi-${launch.runtime.runId ?? "child"}`;
	// The in-process pi-bridge mediator (transport owner). One instance per process.
	const bridge = dependencies.bridge ?? sharedBridgeClient();
	const sessionDir = pibridgeSessionDir(input.parentSessionFile);
	const table = loadAgentBindings(sessionDir);
	const launchChild = dependencies.launchChild ?? launchPibridgeChild;

	// Reuse: a live process still serves the bound session (registry is the truth).
	const bound = table.agents[agentName];
	const live = bound ? findPibridgeEntry({ sessionId: bound.sessionId, sessionFile: bound.sessionFile }) : undefined;
	if (bound && live) {
		const session = withSubagentIdentity(await connectPibridgeSession({ client: bridge, target: { socketPath: live.socketPath }, runtime: launch.runtime }), agentName);
		const wrapped = input.parentSessionFile && bound.alignPoint ? withAlignInjection(session, { parentSessionFile: input.parentSessionFile, binding: bound, agentName, ownReports: input.ownReportEntryIds, fallbackNotice: input.fallbackNotice }) : session;
		return { session: wrapped, action: "reuse", binding: bound };
	}

	// Fork (fresh) or revive (bound but the process is gone; the session file is the agent).
	const revived = Boolean(bound);
	const source = revived && bound!.sessionFile ? { resumeFile: bound!.sessionFile } : { forkParent: input.parentSessionFile };
	const launched = await launchChild({ cwd: launch.cwd, agentName, revived, piArgs: piArgsFromLaunch(launch, source) });
	const entry = await launched.registered;
	const session = withSubagentIdentity(await connectPibridgeSession({ client: bridge, target: { socketPath: entry.socketPath }, runtime: launch.runtime }), agentName);
	const binding: AgentBinding = {
		sessionFile: entry.sessionFile ?? source.resumeFile ?? source.forkParent ?? "",
		sessionId: entry.sessionId ?? String(entry.pid),
		// A fork is born fully aligned with the parent's current end; a revive keeps its stored point.
		alignPoint: revived && bound!.alignPoint ? bound!.alignPoint : input.parentSessionFile && lastEntryId(input.parentSessionFile) ? { entryId: lastEntryId(input.parentSessionFile)! } : undefined,
	};
	upsertAgentBinding(sessionDir, agentName, binding);
	const wrapped = input.parentSessionFile && binding.alignPoint && revived ? withAlignInjection(session, { parentSessionFile: input.parentSessionFile, binding, agentName, ownReports: input.ownReportEntryIds, fallbackNotice: input.fallbackNotice }) : session;
	return { session: wrapped, action: revived ? "revive" : "fork", binding };
}


/** ChildSessionFactory over the pibridge pipeline; wired for `machine: "pibridge"` launches. */
export function createPibridgeChildSessionFactory(): ChildSessionFactory {
	const sessions = new Set<PiBridgeSession>();
	return {
		async create(launch: ChildSessionLaunch): Promise<ChildSession> {
			const result = await dispatchPibridgeAgent({ launch, parentSessionFile: launch.parentSessionFile });
			sessions.add(result.session);
			return result.session;
		},
		async dispose(): Promise<void> {
			// A pibridge child's lifetime is its session's, not this connection's: detach, do not kill.
			sessions.clear();
		},
		async disposeForParent(): Promise<void> {
			sessions.clear();
		},
	};
}
