// The whole loop in real Pi: the user's session (RPC mode, extension loaded) plans with
// swarm_plan, the user approves over the extension UI protocol, members hand off on the board,
// the verifier's mention wakes the coordinator, and swarm_finish writes results.json.
// Every model call goes to a scripted stub on localhost.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { COORDINATOR_POSTS_PER_TURN } from "../src/controller/controller.ts";
import { type Script, StubModel, stubAgentEnv } from "./helpers/stub-model.ts";

const CLI = resolve("node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");

/** `npm i -g` layout: <prefix>/bin/pi -> ../lib/node_modules/<pkg>/dist/bundle/cli.js, run by its shebang. */
function globalPi(): string {
	const prefix = mkdtempSync(join(tmpdir(), "swarm-e2e-prefix-"));
	const pkg = join(prefix, "lib", "node_modules", "@earendil-works", "pi-coding-agent");
	mkdirSync(dirname(pkg), { recursive: true });
	symlinkSync(resolve("node_modules/@earendil-works/pi-coding-agent"), pkg);
	mkdirSync(join(prefix, "bin"));
	const bin = join(prefix, "bin", "pi");
	symlinkSync("../lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js", bin);
	return bin;
}

// Pi is launched both as `node cli.js` and as a globally installed `pi`, whose argv[1] is the
// bin/pi symlink; the members it spawns must start either way.
const LAUNCHES: [string, () => { command: string; args: string[] }][] = [
	["node cli.js", () => ({ command: process.execPath, args: [CLI] })],
	["global bin/pi symlink", () => ({ command: globalPi(), args: [] })],
];

const script: Script = (r) => {
	if (r.member === "coordinator") {
		if (r.lastUser.includes("Plan a swarm")) {
			if (r.step === 0)
				return {
					tool: "swarm_plan",
					args: {
						id: "e2e",
						goal: "Add reader.py with tests",
						members: [
							{ id: "worker-1", role: "worker", brief: "Write reader.py; @verifier when done" },
							{ id: "verifier", role: "verifier", brief: "Run the tests; sign off to @coordinator" },
						],
					},
				};
			return { text: "The swarm is running." };
		}
		if (r.lastUser.includes("Board posts for you")) {
			if (r.step === 0) return { tool: "swarm_finish", args: { summary: "Verified; merge swarm/worker-1." } };
			// The delay lands this reply's cost well after results.json is first written, so the exact
			// totals below hold only if the test waits for the turn to settle.
			return { text: "Finished.", delayMs: 300 };
		}
		return { text: "ok" };
	}
	if (r.step === 0) return { tool: "read_board" };
	const seen = JSON.stringify(r.messages);
	// worker-1 lands reader.py on the team branch, then hands off.
	if (r.member === "worker-1" && r.turn === 0 && r.step === 1) {
		const branch = /git push \. HEAD:(\S+?)`/.exec(r.system)?.[1];
		return {
			tool: "bash",
			args: {
				command: `printf 'x = 1\\n' > reader.py && git add reader.py && git commit -qm reader && git push -q . HEAD:${branch}`,
			},
		};
	}
	if (r.member === "worker-1" && r.step === 2 && r.turn === 0) {
		return { tool: "post_message", args: { text: "reader.py ready on swarm/worker-1, @verifier", kind: "result" } };
	}
	// The verifier signs off only once it has read the worker's result, naming the commit it checked.
	if (r.member === "verifier" && r.step === 1 && seen.includes("reader.py ready") && !seen.includes("signed off")) {
		const branch = /git push \. HEAD:(\S+?)`/.exec(r.system)?.[1];
		return { tool: "bash", args: { command: `git rev-parse --short ${branch}` } };
	}
	if (r.member === "verifier" && r.step === 2 && !seen.includes("signed off")) {
		const sha = /\b[0-9a-f]{7,40}\b/.exec(JSON.stringify(r.messages.at(-1)))?.[0];
		return { tool: "post_message", args: { text: `Tests pass on ${sha}. @coordinator signed off.`, kind: "result" } };
	}
	return { tool: "swarm_wait" };
};

describe.each(LAUNCHES)("end to end in real Pi (%s)", (_name, launch) => {
	it("plans, approves, hands off, wakes the coordinator and finishes", async () => {
		const stub = new StubModel(script);
		const url = await stub.start();
		const home = mkdtempSync(join(tmpdir(), "swarm-e2e-home-"));
		const cwd = mkdtempSync(join(tmpdir(), "swarm-e2e-repo-"));
		const g = (...a: string[]) => execFileSync("git", a, { cwd, stdio: "pipe" });
		g("init", "-q", "-b", "main");
		g("config", "user.email", "t@example.com");
		g("config", "user.name", "t");
		writeFileSync(join(cwd, "README.md"), "hi\n");
		g("add", ".");
		g("commit", "-qm", "init");
		// One turn at a time makes the schedule deterministic, so request counts and cost are exact:
		// planning turn → worker-1 (brief, posts result) → verifier (brief + result in one read, signs
		// off) → coordinator (finishes). Concurrent late handoffs are covered in controller.test.ts.
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(join(cwd, ".pi", "swarm.json"), JSON.stringify({ maxActiveTurns: 1 }));

		const pi = launch();
		const child = spawn(
			pi.command,
			[
				...pi.args,
				"--mode",
				"rpc",
				"--no-session",
				"--no-extensions",
				"-e",
				resolve("src/index.ts"),
				"--provider",
				"huggingface",
				"--model",
				"Qwen/Qwen3.8-27B:wafer",
			],
			{ cwd, env: { PATH: process.env.PATH, ...stubAgentEnv(home, url) }, stdio: ["pipe", "pipe", "pipe"] },
		);
		const selects: string[] = [];
		// Whether the plan card, briefs included, reached the client while each Start prompt was open.
		// Like a person, the client reads the card before answering; it gives up after 3 s, since a
		// card held back until the tool call ends would never arrive first.
		let card = "";
		const cardAtPrompt: boolean[] = [];
		let prompt: { id?: string; options?: string[]; timer: NodeJS.Timeout } | undefined;
		const hasCard = () => card.includes("Write reader.py; @verifier when done");
		const answer = () => {
			if (!prompt) return;
			clearTimeout(prompt.timer);
			cardAtPrompt.push(hasCard());
			child.stdin.write(
				`${JSON.stringify({ type: "extension_ui_response", id: prompt.id, value: prompt.options?.[0] })}\n`,
			);
			prompt = undefined;
		};
		let settled = 0;
		let stderr = "";
		child.stderr.on("data", (d) => {
			stderr += d;
		});
		let buf = "";
		child.stdout.on("data", (d) => {
			buf += d;
			for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
				const line = buf.slice(0, i);
				buf = buf.slice(i + 1);
				let rec: {
					type?: string;
					method?: string;
					id?: string;
					title?: string;
					options?: string[];
					toolName?: string;
					partialResult?: { content?: { text?: string }[] };
					message?: { customType?: string; content?: string };
				};
				try {
					rec = JSON.parse(line);
				} catch {
					continue;
				}
				if (rec.type === "agent_settled") settled++;
				if (rec.type === "tool_execution_update" && rec.toolName === "swarm_plan")
					card = rec.partialResult?.content?.[0]?.text ?? "";
				if (rec.type === "message_end" && rec.message?.customType === "swarm-plan") card = rec.message.content ?? "";
				if (rec.type === "extension_ui_request" && rec.method === "select") {
					selects.push(rec.title ?? "");
					prompt = { id: rec.id, options: rec.options, timer: setTimeout(answer, 3000) };
				}
				if (prompt && hasCard()) answer();
			}
		});
		const results = () => {
			const dir = join(cwd, ".pi", "swarms");
			if (!existsSync(dir)) return undefined;
			for (const run of readdirSync(dir)) {
				const f = join(dir, run, "results.json");
				if (existsSync(f)) return JSON.parse(readFileSync(f, "utf8"));
			}
			return undefined;
		};
		try {
			child.stdin.write(`${JSON.stringify({ id: "1", type: "prompt", message: "/swarm Add reader.py with tests" })}\n`);
			const end = Date.now() + 90_000;
			// results.json is written by swarm_finish, before the finishing turn's last reply. Wait for
			// both coordinator turns (planning, then finishing) to settle so every request has landed.
			while (!results() || settled < 2) {
				if (Date.now() > end || child.exitCode !== null)
					throw new Error(
						`no results.json or turns still running (${settled} settled); requests ${JSON.stringify(stub.requests.map((r) => [r.member, r.turn, r.step]))}; stderr ${stderr.slice(-1500)}`,
					);
				await new Promise((r) => setTimeout(r, 200));
			}
			const r = results();
			expect(selects).toEqual(["Start swarm e2e?"]);
			expect(cardAtPrompt).toEqual([true]);
			expect(r).toMatchObject({ swarm: "e2e", outcome: "done", model: "Qwen/Qwen3.8-27B:wafer", pin: "wafer" });
			expect(r.members["worker-1"].wakes).toBe(1);
			expect(r.members.verifier.wakes).toBe(1);
			expect(r.totals.costUsd).toBeGreaterThan(0);
			expect(stub.count("worker-1")).toBe(4);
			expect(stub.count("verifier")).toBe(4);
			// The coordinator planned (2 requests) and finished after the verifier's mention (2 requests).
			expect(stub.count("coordinator")).toBe(4);
			// Exact cost: every stub reply has 1000 prompt tokens (400 cache reads, 100 cache writes, 500
			// uncached) and 100 out, at $0.06 / $0.03 / $0.12 / $1.96 per M = $0.00025.
			// The coordinator's planning turn and the turn that called swarm_finish (whose last reply
			// lands after results.json is first written) are both counted.
			const PER = 0.00025;
			const final = results();
			expect(final.members.coordinator.costUsd).toBeCloseTo(4 * PER, 9);
			expect(final.members["worker-1"].costUsd).toBeCloseTo(4 * PER, 9);
			expect(final.members.verifier.costUsd).toBeCloseTo(4 * PER, 9);
			expect(final.totals.costUsd).toBeCloseTo(12 * PER, 9);
			// Every token category, for the coordinator (from its session) and the members (from their stats).
			expect(final.members.coordinator).toMatchObject({ input: 2000, cacheRead: 1600, cacheWrite: 400, output: 400 });
			expect(final.members["worker-1"]).toMatchObject({ input: 2000, cacheRead: 1600, cacheWrite: 400, output: 400 });
			expect(final.totals).toMatchObject({ input: 6000, cacheRead: 4800, cacheWrite: 1200, output: 1200 });
		} finally {
			child.stdin.end();
			child.kill("SIGTERM");
			await stub.stop();
		}
	}, 120_000);
});

// The loop from a real run: swarm_finish is refused (no sign-off), and the coordinator, mid-turn,
// posts to the verifier on every step. The verifier cannot answer while the coordinator holds the
// only turn, so without a limit the turn never ends.
const loopScript: Script = (r) => {
	if (r.member === "coordinator") {
		if (r.lastUser.includes("Plan a swarm")) {
			if (r.step === 0)
				return {
					tool: "swarm_plan",
					args: {
						id: "loop",
						goal: "Add reader.py",
						members: [
							{ id: "worker-1", role: "worker", brief: "Write reader.py; @verifier when done" },
							{ id: "verifier", role: "verifier", brief: "Check it; sign off to @coordinator" },
						],
					},
				};
			return { text: "The swarm is running." };
		}
		if (r.step === 0) return { tool: "swarm_finish", args: { summary: "Done." } };
		return { tool: "post_message", args: { text: "@verifier please sign off now" } };
	}
	if (r.step === 0) return { tool: "read_board" };
	const seen = JSON.stringify(r.messages);
	if (r.member === "worker-1" && r.turn === 0 && r.step === 1) {
		const branch = /git push \. HEAD:(\S+?)`/.exec(r.system)?.[1];
		return {
			tool: "bash",
			args: {
				command: `printf 'x = 1\\n' > reader.py && git add reader.py && git commit -qm reader && git push -q . HEAD:${branch}`,
			},
		};
	}
	if (r.member === "worker-1" && r.turn === 0 && r.step === 2)
		return { tool: "post_message", args: { text: "reader.py landed, @verifier", kind: "result" } };
	// The verifier answers once, with no sign-off, then only parks.
	if (r.member === "verifier" && r.step === 1 && seen.includes("reader.py landed") && !seen.includes("looks fine"))
		return { tool: "post_message", args: { text: "@coordinator looks fine so far" } };
	return { tool: "swarm_wait" };
};

describe("a coordinator that keeps posting in real Pi", () => {
	it("has its turn ended after the post limit instead of looping", async () => {
		const stub = new StubModel(loopScript);
		const url = await stub.start();
		const home = mkdtempSync(join(tmpdir(), "swarm-e2e-home-"));
		const cwd = mkdtempSync(join(tmpdir(), "swarm-e2e-repo-"));
		const g = (...a: string[]) => execFileSync("git", a, { cwd, stdio: "pipe" });
		g("init", "-q", "-b", "main");
		g("config", "user.email", "t@example.com");
		g("config", "user.name", "t");
		writeFileSync(join(cwd, "README.md"), "hi\n");
		g("add", ".");
		g("commit", "-qm", "init");
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(join(cwd, ".pi", "swarm.json"), JSON.stringify({ maxActiveTurns: 1 }));
		const child = spawn(
			process.execPath,
			[
				CLI,
				"--mode",
				"rpc",
				"--no-session",
				"--no-extensions",
				"-e",
				resolve("src/index.ts"),
				"--provider",
				"huggingface",
				"--model",
				"Qwen/Qwen3.8-27B:wafer",
			],
			{ cwd, env: { PATH: process.env.PATH, ...stubAgentEnv(home, url) }, stdio: ["pipe", "pipe", "pipe"] },
		);
		let settled = 0;
		let stderr = "";
		child.stderr.on("data", (d) => {
			stderr += d;
		});
		let buf = "";
		child.stdout.on("data", (d) => {
			buf += d;
			for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
				const line = buf.slice(0, i);
				buf = buf.slice(i + 1);
				let rec: { type?: string; method?: string; id?: string; options?: string[] };
				try {
					rec = JSON.parse(line);
				} catch {
					continue;
				}
				if (rec.type === "agent_settled") settled++;
				if (rec.type === "extension_ui_request" && rec.method === "select")
					child.stdin.write(
						`${JSON.stringify({ type: "extension_ui_response", id: rec.id, value: rec.options?.[0] })}\n`,
					);
			}
		});
		const coordinator = () => stub.requests.filter((q) => q.member === "coordinator");
		try {
			child.stdin.write(`${JSON.stringify({ id: "1", type: "prompt", message: "/swarm Add reader.py" })}\n`);
			// The planning turn, then the turn the verifier's post wakes.
			const end = Date.now() + 90_000;
			while (settled < 2) {
				if (Date.now() > end || child.exitCode !== null || coordinator().length > 40)
					throw new Error(
						`the coordinator's turn did not end (${settled} settled, ${coordinator().length} coordinator requests); stderr ${stderr.slice(-1500)}`,
					);
				await new Promise((r) => setTimeout(r, 200));
			}
			await new Promise((r) => setTimeout(r, 1500));
			const turn = coordinator().filter((q) => q.lastUser.includes("Board posts for you"));
			// One refused swarm_finish, then the posts up to the limit; the last one ended the turn.
			expect(turn).toHaveLength(1 + COORDINATOR_POSTS_PER_TURN);
			expect(JSON.stringify(turn[1]?.messages.at(-1))).toContain("swarm_finish refused");
			expect(JSON.stringify(turn.at(-1)?.messages.at(-1))).toContain("Posted #");
			expect(settled).toBe(2);
		} finally {
			child.stdin.end();
			child.kill("SIGTERM");
			await stub.stop();
		}
	}, 120_000);
});
