import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { validatePibridgeSocketId } from "./pibridge-protocol.ts";

/**
 * Child-runtime launcher for pi-bridge sessions, with a graceful degradation
 * chain (agreed ordering):
 *   1. herdr pane  — a running herdr daemon opens a visible TUI pane
 *   2. herdr CLI   — herdr is installed but not running; start it, then open a pane
 *   3. tmux        — no herdr; open a tmux pane
 *   4. headless    — no terminal multiplexer at all; spawn a background process.
 *                     The child is invisible to the user but agent collaboration
 *                     still works. The caller must surface a visible notice.
 *
 * The child binds `socketPath`; readiness is confirmed by connecting to it.
 */

export const PIBRIDGE_SOCKET_ENV = "PI_BRIDGE_SOCKET";
export const PIBRIDGE_SESSION_ID_ENV = "PI_BRIDGE_SESSION_ID";

export type PibridgeTransportKind = "herdr-pane" | "herdr-cli" | "tmux" | "headless";

export interface PibridgeLaunchSpec {
	command: string;
	args: string[];
	socketPath: string;
	sessionId: string;
	/** Window title; revived children append a `[revived]` marker so a silently relaunched pane is visible. */
	title: string;
	kind: PibridgeTransportKind;
}

async function commandExists(command: string): Promise<boolean> {
	return new Promise((resolve) => {
		const child = spawn(command, ["--version"], { stdio: "ignore" });
		child.on("error", () => resolve(false));
		child.on("close", (code) => resolve(code === 0));
	});
}

async function herdrDaemonAlive(): Promise<boolean> {
	return new Promise((resolve) => {
		const child = spawn("herdr", ["daemon", "status"], { stdio: "ignore" });
		child.on("error", () => resolve(false));
		child.on("close", (code) => resolve(code === 0));
	});
}

/** Decide the transport chain from actual availability; injectable for tests. */
export async function selectPibridgeTransport(probes: { herdrCli?: () => Promise<boolean>; herdrDaemon?: () => Promise<boolean>; tmux?: () => Promise<boolean> } = {}): Promise<PibridgeTransportKind> {
	const herdrCli = probes.herdrCli ?? (async () => await commandExists("herdr"));
	const herdrDaemon = probes.herdrDaemon ?? (async () => (await herdrCli()) && await herdrDaemonAlive());
	const tmux = probes.tmux ?? (async () => await commandExists("tmux"));
	if (await herdrDaemon()) return "herdr-pane";
	if (await herdrCli()) return "herdr-cli";
	if (await tmux()) return "tmux";
	return "headless";
}

export function buildPibridgeLaunchSpec(input: { kind: PibridgeTransportKind; cwd: string; agentName: string; revived?: boolean; piArgs?: string[]; socketPath?: string; sessionId?: string }): PibridgeLaunchSpec {
	const sessionId = input.sessionId ?? `s${randomBytes(10).toString("hex")}`;
	validatePibridgeSocketId(sessionId);
	const socketPath = input.socketPath ?? path.join(os.tmpdir(), `pi-bridge-${sessionId}.sock`);
	const title = `${input.agentName}${input.revived ? " [revived]" : ""}`;
	const pi = ["pi", ...(input.piArgs ?? [])];
	switch (input.kind) {
		case "herdr-pane":
		case "herdr-cli":
			return { kind: input.kind, command: "herdr", args: ["pane", "new", "--title", title, "--", ...pi], socketPath, sessionId, title };
		case "tmux":
			return { kind: input.kind, command: "tmux", args: ["new-window", "-d", "-n", title, "--", ...pi], socketPath, sessionId, title };
		case "headless":
			// No TTY: rpc mode keeps the session alive and still fires session_start.
			return { kind: input.kind, command: pi[0]!, args: [...pi.slice(1), "--mode", "rpc"], socketPath, sessionId, title };
	}
}

/** Env the launched child process receives (transport runners merge this). */
export function pibridgeChildEnv(spec: PibridgeLaunchSpec): Record<string, string> {
	return { [PIBRIDGE_SOCKET_ENV]: spec.socketPath, [PIBRIDGE_SESSION_ID_ENV]: spec.sessionId };
}

/** Wait until the child's pi-bridge socket accepts connections. */
export function waitForPibridgeSocket(socketPath: string, timeoutMs = 8_000, pollMs = 100): Promise<void> {
	return new Promise((resolve, reject) => {
		const deadline = Date.now() + timeoutMs;
		const attempt = () => {
			const probe = net.createConnection(socketPath);
			const done = (error?: Error) => {
				probe.destroy();
				if (!error) resolve();
				else if (Date.now() > deadline) reject(new Error(`pi-bridge child did not open its socket within ${timeoutMs}ms.`));
				else setTimeout(attempt, pollMs);
			};
			probe.once("connect", () => done());
			probe.once("error", (error) => done(error));
		};
		attempt();
	});
}

export interface LaunchedPibridgeChild {
	spec: PibridgeLaunchSpec;
	/** Resolves when the child's socket is ready; rejects with a chain-aware message. */
	ready: Promise<void>;
	transportNotice?: string;
}

/** Spawn the child per the selected transport and wait for socket readiness. */
export async function launchPibridgeChild(input: { cwd: string; agentName: string; revived?: boolean; piArgs?: string[]; headlessNotice?: (message: string) => void; spawnOverride?: (spec: PibridgeLaunchSpec) => void; probes?: Parameters<typeof selectPibridgeTransport>[0] }): Promise<LaunchedPibridgeChild> {
	const kind = await selectPibridgeTransport(input.probes);
	const spec = buildPibridgeLaunchSpec({ kind, cwd: input.cwd, agentName: input.agentName, revived: input.revived, ...(input.piArgs ? { piArgs: input.piArgs } : {}) });
	if (kind === "headless") input.headlessNotice?.("pi-bridge: no herdr/tmux available; the child agent runs headless and is invisible to you. Agent collaboration is unaffected.");
	const spawnChild = input.spawnOverride ?? ((childSpec: PibridgeLaunchSpec) => {
		// stdin must stay open: pi's rpc mode exits on stdin EOF.
		const proc = spawn(childSpec.command, childSpec.args, { cwd: input.cwd, env: { ...process.env, ...pibridgeChildEnv(childSpec) }, stdio: ["pipe", "ignore", "pipe"] });
		proc.stdin?.on("error", () => {});
		proc.unref();
	});
	spawnChild(spec);
	return { spec, ready: waitForPibridgeSocket(spec.socketPath), ...(kind === "headless" ? { transportNotice: "child runs headless (no herdr/tmux); invisible to the user" } : {}) };
}

export function socketFileCleanup(socketPath: string): void {
	try {
		fs.unlinkSync(socketPath);
	} catch {
		/* already gone */
	}
}
