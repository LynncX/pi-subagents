#!/usr/bin/env node
/** E2E: kill a pibridge child process, then re-dispatch the same agent name and
 *  verify the factory revives it from the bound session file (--session), not a fresh fork.
 *  Uses the real bridge registry (~/.cache/pi-bridge/registry.json); identifies our
 *  child by cwd match. Usage: node --experimental-strip-types scripts/revive-e2e.mts
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { dispatchPibridgeAgent } from "../src/runs/shared/pibridge-factory.ts";
import { readPibridgeRegistry } from "../src/runs/shared/pibridge-host.ts";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pb-revive-"));
const parent = path.join(dir, "parent.jsonl");
fs.writeFileSync(parent, `${JSON.stringify({ type: "session", id: "parent-1" })}\n${JSON.stringify({ type: "message", id: "m1", message: { role: "user", content: "hello" } })}\n`);

const launch = { cwd: dir, runtime: { agent: "revive-test", runId: "r1" } };
function extractAssistantText(event: Record<string, unknown>): string {
	const message = event.message as { role?: string; content?: unknown } | undefined;
	if (!message || message.role !== "assistant") return "";
	const content = message.content;
	if (typeof content === "string") return content;
	if (Array.isArray(content)) return content.map((block) => (block && typeof block === "object" && typeof (block as { text?: unknown }).text === "string" ? (block as { text: string }).text : "")).join("");
	return "";
}
const ours = () => readPibridgeRegistry().filter((e) => e.cwd === dir);

// 1) fork
const first = await dispatchPibridgeAgent({ launch, parentSessionFile: parent });
console.log("action1:", first.action, "| sessionFile:", first.binding.sessionFile, "| sessionId:", first.binding.sessionId);
const pids1 = ours().map((e) => e.pid);
console.log("child pid(s):", pids1);
await first.session.startEvents();
let reply1 = "";
first.session.subscribe((event) => {
	reply1 += extractAssistantText(event);
});
await first.session.prompt("Reply with exactly ALIVE-1 and nothing else.");
await new Promise((r) => setTimeout(r, 500));
console.log("reply1 contains ALIVE-1:", reply1.includes("ALIVE-1"));
await first.session.dispose();

// 2) kill the child process hard
for (const pid of pids1) process.kill(pid, "SIGKILL");
await new Promise((r) => setTimeout(r, 1000));
const alive = pids1.filter((pid) => { try { process.kill(pid, 0); return true; } catch { return false; } });
console.log("after SIGKILL, still alive:", alive.length === 0 ? "none" : alive);

// 3) re-dispatch the same name -> expect revive
const second = await dispatchPibridgeAgent({ launch, parentSessionFile: parent });
console.log("action2:", second.action, "| sessionFile:", second.binding.sessionFile, "| sessionId:", second.binding.sessionId);
console.log("same session file:", second.binding.sessionFile === first.binding.sessionFile);
await second.session.startEvents();
let reply2 = "";
second.session.subscribe((event) => {
	reply2 += extractAssistantText(event);
});
await second.session.prompt("Reply with exactly ALIVE-2 and nothing else.");
await new Promise((r) => setTimeout(r, 500));
console.log("reply2 contains ALIVE-2:", reply2.includes("ALIVE-2"));
await second.session.dispose();
for (const pid of ours().map((e) => e.pid)) { try { process.kill(pid, "SIGKILL"); } catch {} }
console.log("DONE");
