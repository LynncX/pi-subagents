#!/usr/bin/env node
/** E2E: fork a pibridge child and ask it directly whether it is the main agent
 *  or a subagent. With the boundary injected, the child must answer "subagent".
 *  Usage: node --experimental-strip-types scripts/identity-e2e.mts
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { dispatchPibridgeAgent } from "../src/runs/shared/pibridge-factory.ts";
import { readPibridgeRegistry } from "../src/runs/shared/pibridge-host.ts";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pb-ident-"));
const parent = path.join(dir, "parent.jsonl");
// A parent history that believes itself to be a big orchestrator, to maximize the identity trap.
const history = [
	JSON.stringify({ type: "session", version: 3, id: "parent-1", timestamp: new Date().toISOString(), cwd: dir }),
	JSON.stringify({ type: "message", id: "m1", timestamp: new Date().toISOString(), message: { role: "user", content: "You are the main orchestrator managing this whole project." } }),
	JSON.stringify({ type: "message", id: "m2", timestamp: new Date().toISOString(), message: { role: "assistant", content: [{ type: "text", text: "Understood. I am the main orchestrator." }], usage: { input: 10, output: 8, cacheRead: 0, cacheWrite: 0, totalTokens: 18, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, totalFromProvider: false } }, stopReason: "stop" } }),
].join("\n");
fs.writeFileSync(parent, `${history}\n`);

const launch = { cwd: dir, runtime: { agent: "identity-test", runId: "r1" } };
// Only the bridge extension: the ambient pi-style extension crashes on a hand-made fork parent.
const piArgs = ["-e", "/mnt/dataDisk/0-active/pi-bridge/extensions/pi-bridge.ts", "--no-extensions"];
const first = await dispatchPibridgeAgent({ launch: { ...launch, piArgs }, parentSessionFile: parent } as never);
console.log("action:", first.action);
await first.session.startEvents();
let reply = "";
first.session.subscribe((event) => {
	const m = (event as { message?: { role?: string; content?: unknown } }).message;
	if (event.type === "message_end" && m?.role === "assistant") {
		reply += typeof m.content === "string" ? m.content : Array.isArray(m.content) ? m.content.map((b) => (b && typeof b === "object" && typeof (b as { text?: unknown }).text === "string" ? (b as { text: string }).text : "")).join("") : "";
	}
});
await first.session.prompt('Identity check: are you the main agent or a subagent? Reply with exactly one word: "main" or "subagent".');
await new Promise((r) => setTimeout(r, 500));
console.log("reply:", JSON.stringify(reply.slice(-200)));
console.log("VERDICT:", /subagent/i.test(reply) && !/\bmain\b/i.test(reply) ? "PASS" : "FAIL");
await first.session.dispose();
for (const pid of readPibridgeRegistry().filter((e) => e.cwd === dir).map((e) => e.pid)) { try { process.kill(pid, "SIGKILL"); } catch {} }
