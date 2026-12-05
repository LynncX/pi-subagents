import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * Child launcher for pi-bridge-driven subagents.
 *
 * pi-bridge is generic infrastructure: a child pi instance loads the pi-bridge
 * extension and self-registers in `~/.cache/pi-bridge/registry.json` (pid,
 * socket path, session identity). This module only places the process in a
 * visible pane and then discovers it through the registry — it injects nothing
 * visible pane and then discovers it through the registry — it owns no protocol
 * semantics. The only env it sets is PI_SUBAGENT_CHILD=1, so the ambient
 * pi-subagents copy in the child stays inert (the child is a leaf worker; its
 * identity is conveyed by the parent-side boundary prompt instead).
 *
 * Transport chain (agreed ordering):
 *   1. herdr pane  — the running herdr daemon opens a visible TUI tab
 *   2. herdr CLI   — herdr installed but daemon cold; the CLI call warms it
 *   3. tmux        — no herdr; open a tmux window
 *   4. headless    — no terminal multiplexer; background process, invisible to
 *                     the user. The caller must surface a visible notice.
 */

export type PibridgeTransportKind = "herdr-pane" | "herdr-cli" | "tmux" | "headless";

export interface PibridgeLaunchSpec {
	command: string;
	args: string[];
	/** Ordered CLI invocations; `{paneId}` in args is replaced by the pane id parsed from a `paneIdFromJson` step. */
	steps: Array<{ command: string; args: string[]; paneIdFromJson?: boolean }>;
	title: string;
	kind: PibridgeTransportKind;
}

export interface PibridgeRegistryEntry {
	pid: number;
	socketPath: string;
	protocol: number;
	capabilities?: string[];
	sessionId: string | null;
	sessionFile: string | null;
	cwd: string;
	startedAt: string;
}

/** pi-bridge's registry; PI_BRIDGE_REGISTRY overrides the path (tests, non-default caches). */
function registryPath(): string {
	return process.env.PI_BRIDGE_REGISTRY ?? path.join(os.homedir(), ".cache", "pi-bridge", "registry.json");
}

export function readPibridgeRegistry(): PibridgeRegistryEntry[] {
	try {
		const parsed = JSON.parse(fs.readFileSync(registryPath(), "utf8")) as unknown;
		return Array.isArray(parsed) ? (parsed as PibridgeRegistryEntry[]) : [];
	} catch {
		return [];
	}
}

function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** Find the live registry entry for a bound child (session file is the identity).
 *  The registry can hold stale rows after SIGKILL, so entries are liveness-probed. */
export function findPibridgeEntry(bound: { sessionId?: string; sessionFile?: string }): PibridgeRegistryEntry | undefined {
	const entries = readPibridgeRegistry();
	return (
		entries.find((entry) => bound.sessionFile && entry.sessionFile === bound.sessionFile && processAlive(entry.pid)) ??
		entries.find((entry) => bound.sessionId && entry.sessionId === bound.sessionId && processAlive(entry.pid))
	);
}

/** Resolve when the registry gains an entry that was not in `before` (optionally matched by cwd). */
export function waitForPibridgeRegistration(before: ReadonlySet<number>, timeoutMs = 120_000, pollMs = 250, cwd?: string): Promise<PibridgeRegistryEntry> {
	const deadline = Date.now() + timeoutMs;
	return new Promise((resolve, reject) => {
		const attempt = () => {
			const entry = readPibridgeRegistry().find((candidate) => !before.has(candidate.pid) && (cwd === undefined || candidate.cwd === cwd));
			if (entry) return resolve(entry);
			if (Date.now() > deadline) return reject(new Error(`pi-bridge child did not register itself within ${timeoutMs}ms (registry ${registryPath()}).`));
			setTimeout(attempt, pollMs);
		};
		attempt();
	});
}

async function commandExists(command: string): Promise<boolean> {
	return new Promise((resolve) => {
		const child = spawn(command, ["--version"], { stdio: "ignore" });
		child.on("error", () => resolve(false));
		child.on("close", (code) => resolve(code === 0));
	});
}

/** A live daemon answers `pane list`; herdr has no `daemon status` subcommand. */
async function herdrDaemonAlive(): Promise<boolean> {
	return new Promise((resolve) => {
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

export function buildPibridgeLaunchSpec(input: { kind: PibridgeTransportKind; cwd: string; agentName: string; revived?: boolean; piArgs?: string[] }): PibridgeLaunchSpec {
	const title = `${input.agentName}${input.revived ? " [revived]" : ""}`;
	// herdr pane run joins argv with spaces and types the line into the pane shell, so every
	// token must be shell-quoted: flags like --session would otherwise be eaten by herdr's
	// own parser, and tokens with spaces would split. tmux/headless pass argv directly.
	const piArgs = input.piArgs ?? [];
	// `env PI_SUBAGENT_CHILD=1` marks the child as a leaf worker: its ambient pi-subagents
	// copy stays inert (delegation is forbidden there), matching the runtime state of
	// traditional non-fanout children.
	const envPrefix = ["env", "PI_SUBAGENT_CHILD=1"];
	const herdrPi = [...envPrefix, "pi", ...piArgs].map(shellQuote);
	const pi = ["env", "PI_SUBAGENT_CHILD=1", "pi", ...piArgs];
	if (input.kind === "herdr-pane" || input.kind === "herdr-cli") {
		return {
			kind: input.kind,
			command: "herdr",
			args: ["tab", "create", "--cwd", input.cwd, "--label", title],
			steps: [
				{ command: "herdr", args: ["tab", "create", "--cwd", input.cwd, "--label", title], paneIdFromJson: true },
				{ command: "herdr", args: ["pane", "run", "{paneId}", ...herdrPi] },
			],
			title,
		};
	}
	if (input.kind === "tmux") {
		return {
			kind: input.kind,
			command: "tmux",
			args: ["new-window", "-d", "-c", input.cwd, "-n", title, "--", ...pi],
			steps: [{ command: "tmux", args: ["new-window", "-d", "-c", input.cwd, "-n", title, "--", ...pi] }],
			title,
		};
	}
	// No TTY: rpc mode keeps the session alive and still fires session_start.
	return { kind: input.kind, command: pi[0]!, args: [...pi.slice(1), "--mode", "rpc"], steps: [{ command: pi[0]!, args: [...pi.slice(1), "--mode", "rpc"] }], title };
}

function shellQuote(token: string): string {
	return /^-|[^A-Za-z0-9_/:.,+=@]/.test(token) ? `'${token.replaceAll("'", `'\\''`)}'` : token;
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

export interface LaunchedPibridgeChild {
	spec: PibridgeLaunchSpec;
	/** Resolves with the child's registry entry once it has self-registered. */
	registered: Promise<PibridgeRegistryEntry>;
	transportNotice?: string;
}

/** Spawn the child per the selected transport and wait for its registry self-registration. */
export async function launchPibridgeChild(input: { cwd: string; agentName: string; revived?: boolean; piArgs?: string[]; headlessNotice?: (message: string) => void; spawnOverride?: (spec: PibridgeLaunchSpec) => Promise<void> | void; probes?: Parameters<typeof selectPibridgeTransport>[0]; registrationTimeoutMs?: number }): Promise<LaunchedPibridgeChild> {
	const kind = await selectPibridgeTransport(input.probes);
	// Snapshot before spawning: the child identifies itself as the registry delta.
	const before = new Set(readPibridgeRegistry().map((entry) => entry.pid));
	const spec = buildPibridgeLaunchSpec({ kind, cwd: input.cwd, agentName: input.agentName, revived: input.revived, ...(input.piArgs ? { piArgs: input.piArgs } : {}) });
	if (kind === "headless") input.headlessNotice?.("pi-bridge: no herdr/tmux available; the child agent runs headless and is invisible to you. Agent collaboration is unaffected.");
	const runSteps = input.spawnOverride ?? (async (childSpec: PibridgeLaunchSpec) => {
		let paneId: string | undefined;
		for (const step of childSpec.steps) {
			const args = step.args.map((arg) => (arg === "{paneId}" ? paneId! : arg));
			// stdin must stay open: pi's rpc mode exits on stdin EOF.
			const proc = spawn(step.command, args, { cwd: input.cwd, stdio: ["pipe", step.paneIdFromJson ? "pipe" : "ignore", "pipe"] });
			proc.stdin?.on("error", () => {});
			const stdout = await new Promise<string>((resolve, reject) => {
				let out = "";
				proc.stdout?.on("data", (chunk: Buffer) => {
					out += chunk.toString("utf-8");
				});
				proc.once("error", reject);
				proc.once("close", (code) => code === 0 ? resolve(out) : reject(new Error(`${step.command} ${step.args.join(" ")} exited with ${code}.`)));
			});
			proc.unref();
			if (step.paneIdFromJson) paneId = parseHerdrPaneId(stdout);
		}
	});
	await runSteps(spec);
	return {
		spec,
		registered: waitForPibridgeRegistration(before, input.registrationTimeoutMs, 250, input.cwd),
		...(kind === "headless" ? { transportNotice: "child runs headless (no herdr/tmux); invisible to the user" } : {}),
	};
}
