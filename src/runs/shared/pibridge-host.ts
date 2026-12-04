import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { PIBRIDGE_PROTOCOL, validatePibridgeSocketId } from "./pibridge-protocol.ts";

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

export interface PibridgeLaunchStep {
	command: string;
	args: string[];
	/** Parse `result.root_pane.pane_id` from the step's stdout JSON and substitute it for `{paneId}` in later steps. */
	paneIdFromJson?: boolean;
}

export interface PibridgeLaunchSpec {
	/** First step, kept for headless (single-process) launches. */
	command: string;
	args: string[];
	/** Ordered CLI invocations; `{paneId}` in args is replaced by the pane id parsed from a `paneIdFromJson` step. */
	steps: PibridgeLaunchStep[];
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
		// `herdr daemon status` does not exist; a live daemon answers `pane list` on the socket.
		const child = spawn("herdr", ["pane", "list"], { stdio: "ignore" });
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
	// Pane processes inherit the multiplexer *server's* environment (or a fresh shell),
	// not this client spawn's, so the bridge env must ride with the pane itself:
	// herdr carries it natively (`tab create --env`); tmux wraps the command in `env`.
	switch (input.kind) {
		case "herdr-pane":
		case "herdr-cli": {
			const envFlags = ["--env", `PI_BRIDGE_SOCKET=${socketPath}`, "--env", `PI_BRIDGE_SESSION_ID=${sessionId}`];
			return {
				kind: input.kind,
				command: "herdr",
				args: ["tab", "create", "--cwd", input.cwd, "--label", title, ...envFlags],
				steps: [
					{ command: "herdr", args: ["tab", "create", "--cwd", input.cwd, "--label", title, ...envFlags], paneIdFromJson: true },
					// The pane inherits the tab's env; `env` also re-asserts it in case the pane shell sanitizes.
					{ command: "herdr", args: ["pane", "run", "{paneId}", "env", `PI_BRIDGE_SOCKET=${socketPath}`, `PI_BRIDGE_SESSION_ID=${sessionId}`, ...pi] },
				],
				socketPath, sessionId, title,
			};
		}
		case "tmux":
			return {
				kind: input.kind,
				command: "tmux",
				args: ["new-window", "-d", "-c", input.cwd, "-n", title, "--", "env", `PI_BRIDGE_SOCKET=${socketPath}`, `PI_BRIDGE_SESSION_ID=${sessionId}`, ...pi],
				steps: [{ command: "tmux", args: ["new-window", "-d", "-c", input.cwd, "-n", title, "--", "env", `PI_BRIDGE_SOCKET=${socketPath}`, `PI_BRIDGE_SESSION_ID=${sessionId}`, ...pi] }],
				socketPath, sessionId, title,
			};
		case "headless":
			// No TTY: rpc mode keeps the session alive and still fires session_start.
			return { kind: input.kind, command: pi[0]!, args: [...pi.slice(1), "--mode", "rpc"], steps: [{ command: pi[0]!, args: [...pi.slice(1), "--mode", "rpc"] }], socketPath, sessionId, title };
	}
}

/** Env the launched child process receives (transport runners merge this). */
export function pibridgeChildEnv(spec: PibridgeLaunchSpec): Record<string, string> {
	return { [PIBRIDGE_SOCKET_ENV]: spec.socketPath, [PIBRIDGE_SESSION_ID_ENV]: spec.sessionId };
}

/** One JSONL frame read from a pibridge socket, or null on close/timeout. */
function readPibridgeFrame(socketPath: string, sessionId: string, timeoutMs: number): Promise<{ type: string; sessionMatches: boolean } | null> {
	return new Promise((resolve) => {
		const probe = net.createConnection(socketPath);
		let buffer = "";
		const finish = (value: { type: string; sessionMatches: boolean } | null) => {
			probe.destroy();
			resolve(value);
		};
		const timer = setTimeout(() => finish(null), timeoutMs);
		probe.on("data", (chunk: Buffer) => {
			buffer += chunk.toString("utf-8");
			const line = buffer.split("\n")[0];
			if (!line) return;
			clearTimeout(timer);
			try {
				const frame = JSON.parse(line) as { v?: number; sessionId?: string; type?: string };
				if (frame.v !== PIBRIDGE_PROTOCOL) return finish(null);
				finish({ type: frame.type ?? "", sessionMatches: frame.sessionId === sessionId });
			} catch {
				finish(null);
			}
		});
		probe.once("error", () => {
			clearTimeout(timer);
			finish(null);
		});
		probe.once("close", () => {
			clearTimeout(timer);
			finish(null);
		});
	});
}

/** Wait until a pi-bridge child owns this socket AND proves its identity: with a sessionId, the first frame must be a v2 `ready` carrying it. A stale socket from a dead child — or a path grabbed by another pi process — fails the check, so the caller never binds to the wrong child. */
export async function waitForPibridgeSocket(socketPath: string, timeoutMs = 8_000, pollMs = 100, sessionId?: string): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	let lastError = "no socket";
	for (;;) {
		if (!fs.existsSync(socketPath)) lastError = "socket file missing";
		else if (!sessionId) {
			const connected = await new Promise<boolean>((resolve) => {
				const conn = net.createConnection(socketPath);
				conn.once("connect", () => {
					conn.destroy();
					resolve(true);
				});
				conn.once("error", () => resolve(false));
				setTimeout(() => {
					conn.destroy();
					resolve(false);
				}, 500);
			});
			if (connected) return;
			lastError = "socket exists but refuses connections";
		} else {
			const frame = await readPibridgeFrame(socketPath, sessionId, Math.min(2_000, Math.max(500, deadline - Date.now())));
			if (frame?.sessionMatches && frame.type === "ready") return;
			lastError = frame ? (frame.sessionMatches ? `first frame was '${frame.type}', not ready` : "session identity mismatch on the socket") : "socket exists but sent no v2 frame";
		}
		if (Date.now() > deadline) throw new Error(`pi-bridge child did not prove itself on ${socketPath} within ${timeoutMs}ms (${lastError}).`);
		await new Promise((resolve) => setTimeout(resolve, pollMs));
	}
}

export interface LaunchedPibridgeChild {
	spec: PibridgeLaunchSpec;
	/** Resolves when the child's socket is ready; rejects with a chain-aware message. */
	ready: Promise<void>;
	transportNotice?: string;
}

/** Spawn the child per the selected transport and wait for socket readiness. */
export async function launchPibridgeChild(input: { cwd: string; agentName: string; revived?: boolean; piArgs?: string[]; headlessNotice?: (message: string) => void; spawnOverride?: (spec: PibridgeLaunchSpec) => Promise<void> | void; probes?: Parameters<typeof selectPibridgeTransport>[0] }): Promise<LaunchedPibridgeChild> {
	const kind = await selectPibridgeTransport(input.probes);
	const spec = buildPibridgeLaunchSpec({ kind, cwd: input.cwd, agentName: input.agentName, revived: input.revived, ...(input.piArgs ? { piArgs: input.piArgs } : {}) });
	if (kind === "headless") input.headlessNotice?.("pi-bridge: no herdr/tmux available; the child agent runs headless and is invisible to you. Agent collaboration is unaffected.");
	const runSteps = input.spawnOverride ?? (async (childSpec: PibridgeLaunchSpec) => {
		let paneId: string | undefined;
		for (const step of childSpec.steps) {
			const args = step.args.map((arg) => (arg === "{paneId}" ? paneId! : arg));
			// stdin must stay open: pi's rpc mode exits on stdin EOF.
			const proc = spawn(step.command, args, { cwd: input.cwd, env: { ...process.env, ...pibridgeChildEnv(childSpec) }, stdio: ["pipe", "pipe", "pipe"] });
			proc.stdin?.on("error", () => {});
			const stdout = await new Promise<string>((resolve, reject) => {
				let out = "";
				proc.stdout?.on("data", (chunk: Buffer) => {
					out += chunk.toString("utf-8");
				});
				proc.once("error", reject);
				proc.once("close", (code) => code === 0 ? resolve(out) : reject(new Error(`${step.command} ${step.args[0]} exited with ${code}.`)));
			});
			proc.unref();
			if (step.paneIdFromJson) paneId = parseHerdrPaneId(stdout);
		}
	});
	await runSteps(spec);
	// Await readiness here: callers connect immediately after this returns, and a
	// cold pi start (many extensions) can take far longer than a probe interval.
	const ready = waitForPibridgeSocket(spec.socketPath, 120_000, 250, spec.sessionId);
	return { spec, ready, ...(kind === "headless" ? { transportNotice: "child runs headless (no herdr/tmux); invisible to the user" } : {}) };
}

/** Extract `result.root_pane.pane_id` from a `herdr tab create` JSON reply. */
export function parseHerdrPaneId(stdout: string): string | undefined {
	try {
		const parsed = JSON.parse(stdout) as { result?: { root_pane?: { pane_id?: string } } };
		const id = parsed.result?.root_pane?.pane_id;
		return typeof id === "string" && id ? id : undefined;
	} catch {
		return undefined;
	}
}

export function socketFileCleanup(socketPath: string): void {
	try {
		fs.unlinkSync(socketPath);
	} catch {
		/* already gone */
	}
}
