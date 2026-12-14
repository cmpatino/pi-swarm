// End-to-end tests of the controller with real Pi children and a scripted stub model.
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
	COORDINATOR_POSTS_PER_TURN,
	type FinishRefusal,
	type RunResults,
	STUCK_WAKES,
	SwarmController,
} from "../src/controller/controller.ts";
import { DEFAULT_POLICY, type SwarmPolicy } from "../src/policy.ts";
import { loadPrompts } from "../src/prompts.ts";
import { type BoardEntry, type HostedModel, type SwarmPlan, type Usage, ZERO_USAGE } from "../src/types.ts";
import { type Call, type Script, StubModel } from "./helpers/stub-model.ts";

const CLI = resolve("node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
const MEMBER_EXT = resolve("src/member.ts");
const MODEL: HostedModel = {
	provider: "huggingface",
	model: "Qwen/Qwen3.8-27B",
	pin: "wafer",
	route: "HF router",
	contextWindow: 262144,
	maxOutputTokens: 32768,
	price: { input: 0.06, output: 1.96 },
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 30_000, what = "condition"): Promise<void> {
	const end = Date.now() + ms;
	while (!cond()) {
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
		await sleep(50);
	}
}

// A test can take over the script for some requests.
let hook: ((r: Parameters<Script>[0]) => ReturnType<Script> | undefined) | undefined;

// Each member: read the board, post its handoff, then park.
const script: Script = (r) => {
	const h = hook?.(r);
	if (h) return h;
	if (r.member === "worker-1") {
		if (r.step === 0) return { tool: "read_board" };
		if (r.step === 1 && r.turn === 0)
			return {
				tool: "post_message",
				args: { text: "Reader done on swarm/worker-1, @verifier please check", kind: "result" },
			};
		return { tool: "swarm_wait", args: { reason: "verifier" } };
	}
	if (r.member === "verifier") {
		if (r.step === 0) return { tool: "read_board" };
		if (r.step === 1 && r.turn === 0)
			return { tool: "post_message", args: { text: "Tests pass. @coordinator signed off." } };
		return { tool: "swarm_wait" };
	}
	return { text: "?" };
};

let stub: StubModel;
let home: string;

function repo(): string {
	const dir = mkdtempSync(join(tmpdir(), "swarm-repo-"));
	const g = (...a: string[]) => execFileSync("git", a, { cwd: dir, stdio: "pipe" });
	g("init", "-q", "-b", "main");
	g("config", "user.email", "t@example.com");
	g("config", "user.name", "t");
	writeFileSync(join(dir, "README.md"), "hi\n");
	g("add", ".");
	g("commit", "-qm", "init");
	return dir;
}

/**
 * What a worker and the verifier do before a finish: land a commit on the team branch, then the
 * verifier reports on it (unless `report` is false).
 */
function land(c: SwarmController, cwd: string, report = true): string {
	const g = (...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8" }).trim();
	const head = g("rev-parse", c.branch);
	const commit = g("commit-tree", `${head}^{tree}`, "-p", head, "-m", "landed");
	g("update-ref", `refs/heads/${c.branch}`, commit);
	if (report) signOff(c, commit);
	return commit;
}

/** The verifier's checkout moves to `commit` (as a wake does), then it reports `text` from there. */
function signOff(
	c: SwarmController,
	commit: string,
	text = `Verified ${commit.slice(0, 7)}. @coordinator signed off.`,
) {
	const vwt = join(c.runDir, "worktrees", "verifier");
	execFileSync("git", ["checkout", "-q", "--force", "--detach", commit], { cwd: vwt, stdio: "pipe" });
	return c.board.postSync("verifier", { text, kind: "result" });
}

/** Land a commit adding `path` on `branch`, built in a private index (no checkout holds the branch). */
function landFile(cwd: string, branch: string, path: string, content: string): string {
	const index = join(mkdtempSync(join(tmpdir(), "swarm-index-")), "index");
	const g = (...a: string[]) =>
		execFileSync("git", a, { cwd, encoding: "utf8", env: { ...process.env, GIT_INDEX_FILE: index } }).trim();
	const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd, input: content, encoding: "utf8" }).trim();
	g("read-tree", branch);
	g("update-index", "--add", "--cacheinfo", `100644,${blob},${path}`);
	const commit = g("commit-tree", g("write-tree"), "-p", branch, "-m", `add ${path}`);
	g("update-ref", `refs/heads/${branch}`, commit);
	return commit;
}

/**
 * Whether the controller has parked `id` and its turn has settled. A post that lands before then
 * (while its swarm_wait is still on the way) is handed over in the same turn, not as a new wake.
 */
function parked(c: SwarmController, id: string): boolean {
	const m = c.snapshot().members.find((x) => x.id === id);
	return m?.state === "waiting" && m.activity.startsWith("parked") && m.wakes > 0;
}

function plan(): SwarmPlan {
	return {
		id: "t",
		goal: "test goal",
		model: MODEL,
		boardPath: ".pi/swarms/t/",
		members: [
			{ id: "coordinator", role: "coordinator", workspace: { kind: "session" }, brief: "coordinate" },
			{
				id: "worker-1",
				role: "worker",
				workspace: { kind: "worktree", branch: "swarm/worker-1" },
				brief: "Build reader.py",
			},
			{ id: "verifier", role: "verifier", workspace: { kind: "readonly" }, brief: "Verify worker-1" },
			{ id: "monitor", role: "monitor", workspace: { kind: "none" }, brief: "rules" },
		],
	};
}

function controller(
	cwd: string,
	policy: Partial<SwarmPolicy> = {},
	mentions: BoardEntry[] = [],
	onMention?: (e: BoardEntry[], o: { triggerTurn: boolean }) => void,
	coordinatorUsage?: () => Usage,
	extra: Partial<ConstructorParameters<typeof SwarmController>[0]> = {},
) {
	const c: SwarmController = track(
		new SwarmController({
			...extra,
			cwd,
			plan: extra.plan ?? plan(),
			policy: { ...DEFAULT_POLICY, ...policy },
			pi: { command: process.execPath, args: [CLI] },
			memberExtension: MEMBER_EXT,
			env: { HOME: home, PI_CODING_AGENT_DIR: join(home, ".pi", "agent"), HF_TOKEN: "stub-token", PI_OFFLINE: "1" },
			monitorIntervalMs: 60_000,
			coordinatorUsage,
			onCoordinatorMention: (e, o) => {
				mentions.push(...e);
				if (onMention) onMention(e, o);
				// No session here: without a custom handler, an admitted coordinator turn settles at once.
				else if (o.triggerTurn) setTimeout(() => c.setCoordinatorBusy(false), 0);
			},
		}),
	);
	return c;
}

// Every controller a test creates is stopped afterwards, even when an assertion fails first.
const live: SwarmController[] = [];
function track(c: SwarmController): SwarmController {
	live.push(c);
	return c;
}
afterEach(async () => {
	await Promise.allSettled(live.splice(0).map((c) => c.stop()));
});

beforeAll(async () => {
	stub = new StubModel(script);
	const url = await stub.start();
	home = mkdtempSync(join(tmpdir(), "swarm-home-"));
	mkdirSync(join(home, ".pi", "agent"), { recursive: true });
	writeFileSync(
		join(home, ".pi", "agent", "models.json"),
		JSON.stringify({
			providers: {
				huggingface: {
					baseUrl: url,
					models: [
						{
							id: "Qwen/Qwen3.8-27B:wafer",
							name: "Qwen/Qwen3.8-27B:wafer",
							reasoning: false,
							input: ["text"],
							contextWindow: 262144,
							maxTokens: 32768,
							cost: { input: 0.06, output: 1.96, cacheRead: 0.03, cacheWrite: 0.12 },
						},
					],
				},
			},
		}),
	);
});

afterAll(async () => {
	await stub?.stop();
});

describe("SwarmController with real Pi children", () => {
	it("briefs, hands off on mentions, parks with no requests, and cleans up", async () => {
		const cwd = repo();
		const mentions: BoardEntry[] = [];
		const c = controller(cwd, {}, mentions);
		await c.start();
		try {
			// worker-1 reads its brief and hands off to the verifier, which signs off to the coordinator.
			await until(() => mentions.length > 0, 20_000, "coordinator mention").catch((e) => {
				console.log(
					"DEBUG",
					JSON.stringify(
						{
							posts: c.board.entries,
							members: c.snapshot().members.map((m) => [m.id, m.state, m.activity, m.wakes]),
							reqs: stub.requests.map((r) => [r.member, r.turn, r.step]),
						},
						null,
						1,
					),
				);
				throw e;
			});
			expect(mentions[0]).toMatchObject({ from: "verifier", to: ["coordinator"] });
			await until(() => c.snapshot().members.every((m) => m.state !== "working" && m.state !== "tool"), 20_000, "park");
			const texts = c.board.entries.map((e) => `${e.from}:${e.kind}`);
			expect(texts).toEqual(
				expect.arrayContaining(["coordinator:brief", "worker-1:result", "verifier:message", "system:system"]),
			);

			// Parked members make no requests.
			const parked = stub.requests.length;
			await sleep(1500);
			expect(stub.requests.length).toBe(parked);

			// Unknown names and mentions inside code wake nobody.
			c.post({ text: "@ghost should not wake, nor `@worker-1` in code" });
			await sleep(1000);
			expect(stub.requests.length).toBe(parked);

			// A repeated mention gives one wake.
			const wakes = c.snapshot().members.find((m) => m.id === "worker-1")!.wakes;
			c.post({ text: "@worker-1 one more thing" });
			c.post({ text: "@worker-1 and another" });
			await until(() => c.snapshot().members.find((m) => m.id === "worker-1")!.wakes > wakes, 20_000, "wake");
			await until(
				() => c.snapshot().members.every((m) => m.state !== "working" && m.state !== "tool"),
				20_000,
				"park 2",
			);
			await sleep(500);
			expect(c.snapshot().members.find((m) => m.id === "worker-1")!.wakes).toBe(wakes + 1);

			const w1 = c.snapshot().members.find((m) => m.id === "worker-1")!;
			expect(w1.usage.input).toBeGreaterThan(0);
			expect(w1.usage.costUsd).toBeGreaterThan(0);
		} finally {
			// Leave an edit in the worktree: cleanup must keep it.
			const wt = join(c.runDir, "worktrees", "worker-1");
			if (existsSync(wt)) writeFileSync(join(wt, "draft.py"), "x = 1\n");
			land(c, cwd);
			const results = (await c.finish("All done")) as RunResults;
			expect(results.outcome).toBe("done");
			expect(results?.worktrees.kept[0]?.reason).toMatch(/uncommitted/);
			expect(readFileSync(join(wt, "draft.py"), "utf8")).toBe("x = 1\n");
		}
		const saved = JSON.parse(readFileSync(join(c.runDir, "results.json"), "utf8"));
		expect(saved).toMatchObject({ outcome: "done", model: "Qwen/Qwen3.8-27B:wafer", pin: "wafer" });
		expect(saved.members["worker-1"].wakes).toBeGreaterThanOrEqual(2);
		expect(existsSync(join(c.runDir, "board.jsonl"))).toBe(true);
		expect(existsSync(join(c.runDir, "plan.json"))).toBe(true);
		expect(existsSync(join(c.runDir, "members.json"))).toBe(true);
		expect(
			c
				.snapshot()
				.members.filter((m) => m.role === "worker")
				.every((m) => m.state === "stopped"),
		).toBe(true);
	}, 120_000);

	it("a mention that races with parking is handed over instead of parked", async () => {
		const cwd = repo();
		const c = controller(cwd);
		let raced = false;
		const from = stub.requests.length;
		const mine = () => stub.requests.slice(from);
		hook = (r) => {
			if (r.member === "verifier") return r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" };
			if (r.member !== "worker-1") return undefined;
			if (r.step === 0) return { tool: "read_board" };
			if (r.step === 1) {
				// The coordinator posts after worker-1 read the board, just before it parks.
				c.post({ text: "@worker-1 late note: use little-endian" });
				raced = true;
				return { tool: "swarm_wait" };
			}
			return { tool: "swarm_wait" };
		};
		try {
			await c.start();
			await until(() => raced, 30_000, "race");
			await until(() => mine().some((r) => r.member === "worker-1" && r.step === 2), 20_000, "second park");
			await until(() => c.snapshot().members.every((m) => m.state !== "working" && m.state !== "tool"), 20_000, "park");
			await sleep(500);
			const handed = mine().find((r) => r.member === "worker-1" && r.step === 2)!;
			const toolText = JSON.stringify(handed.messages.at(-1));
			expect(toolText).toContain("not parked");
			expect(toolText).toContain("late note");
			// Handled inside the same turn: no second wake, nothing left unread.
			expect(c.snapshot().members.find((m) => m.id === "worker-1")!.wakes).toBe(1);
			expect(c.board.unreadFor("worker-1")).toEqual([]);
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 90_000);

	it("a mention between read_board and post_message is not lost when the member parks", async () => {
		const cwd = repo();
		const c = controller(cwd);
		const from = stub.requests.length;
		const mine = () => stub.requests.slice(from);
		hook = (r) => {
			if (r.member === "verifier") return r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" };
			if (r.member !== "worker-1") return undefined;
			if (r.step === 0) return { tool: "read_board" };
			if (r.step === 1) {
				// The verifier mentions worker-1 after its read; worker-1 posts its result without reading.
				c.board.postSync("verifier", { text: "@worker-1 also handle u64" });
				return { tool: "post_message", args: { text: "Reader done, @verifier" } };
			}
			return { tool: "swarm_wait" };
		};
		try {
			await c.start();
			await until(() => mine().some((r) => r.member === "worker-1" && r.step === 3), 30_000, "second park");
			const handed = mine().find((r) => r.member === "worker-1" && r.step === 3)!;
			expect(JSON.stringify(handed.messages.at(-1))).toContain("also handle u64");
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 90_000);

	it("a read-only verifier cannot write files or change the user's checkout", async () => {
		const cwd = repo();
		const c = controller(cwd);
		const from = stub.requests.length;
		const mine = () => stub.requests.slice(from);
		let results: Awaited<ReturnType<typeof c.stop>> | undefined;
		hook = (r) => {
			if (r.member === "worker-1") return r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" };
			if (r.member !== "verifier") return undefined;
			if (r.step === 0) return { tool: "write", args: { path: join(cwd, "hacked.txt"), content: "x" } };
			if (r.step === 1) return { tool: "bash", args: { command: "echo x > scratch.txt" } };
			return { tool: "swarm_wait" };
		};
		try {
			await c.start();
			await until(() => mine().some((r) => r.member === "verifier" && r.step === 2), 30_000, "verifier done");
			const after = mine().find((r) => r.member === "verifier" && r.step === 1)!;
			const writeResult = JSON.stringify(after.messages.at(-1));
			expect(writeResult).toMatch(/write/i);
			expect(writeResult).not.toMatch(/Successfully/);
			expect(existsSync(join(cwd, "hacked.txt"))).toBe(false);
			// bash runs in the scratch checkout, not the user's.
			expect(existsSync(join(cwd, "scratch.txt"))).toBe(false);
			expect(existsSync(join(c.runDir, "worktrees", "verifier", "scratch.txt"))).toBe(true);
			expect(execFileSync("git", ["status", "--porcelain"], { cwd }).toString()).toBe("");
		} finally {
			hook = undefined;
			// Shut down even when an assertion above fails, so no Pi child or socket outlives the test.
			results = await c.stop();
		}
		// The verifier's untracked file makes its scratch checkout dirty: teardown keeps it.
		expect(results?.worktrees.kept.map((k) => k.path)).toContain(join(c.runDir, "worktrees", "verifier"));
		expect(readFileSync(join(c.runDir, "worktrees", "verifier", "scratch.txt"), "utf8")).toBe("x\n");
	}, 90_000);

	// What Qwen3.5-9B members did in two recorded runs of the README example: a worker cd'd into
	// the user's checkout and switched it to a branch of its own, wrote temporary files in /tmp, and
	// the verifier checked out the team branch, which then refused the workers' pushes.
	it("members cannot move the user's checkout, write outside their folders or check out the team branch", async () => {
		const cwd = repo();
		const c = controller(cwd);
		const from = stub.requests.length;
		const mine = () => stub.requests.slice(from);
		const outside = join(tmpdir(), `swarm-escape-${process.pid}-${Date.now()}.txt`);
		// A git command the guardrail cannot see (run by another program) still acts on the worker's own checkout.
		const hidden = `'${process.execPath}' -e 'process.chdir(process.argv[1]); require("child_process").execFileSync("git", ["checkout", "-q", "-b", "hidden-branch"])' '${cwd}'`;
		const worker = [
			`cd ${cwd} && git checkout -q -b temp-main`,
			`echo x > ${outside}`,
			hidden,
			`printf 'x = 1\\n' > reader.py && git add reader.py && git commit -qm reader && git push -q . HEAD:${c.branch}`,
		];
		hook = (r) => {
			if (r.member === "verifier")
				return r.turn === 0 && r.step === 0
					? { tool: "bash", args: { command: `git checkout ${c.branch}` } }
					: { tool: "swarm_wait" };
			if (r.member !== "worker-1") return undefined;
			const cmd = r.turn === 0 ? worker[r.step] : undefined;
			return cmd ? { tool: "bash", args: { command: cmd } } : { tool: "swarm_wait" };
		};
		const resultOf = (member: string, step: number) =>
			JSON.stringify(
				mine()
					.find((r) => r.member === member && r.turn === 0 && r.step === step + 1)
					?.messages.at(-1),
			);
		let results: RunResults | undefined;
		try {
			await c.start();
			await until(() => mine().some((r) => r.member === "worker-1" && r.step === worker.length), 60_000, "worker done");
			await until(() => mine().some((r) => r.member === "verifier" && r.step === 1), 30_000, "verifier done");
			expect(resultOf("worker-1", 0)).toMatch(/Refused: cd .* leaves your workspace/);
			expect(resultOf("worker-1", 1)).toMatch(/Refused: writing to .* is outside/);
			expect(existsSync(outside)).toBe(false);
			expect(resultOf("verifier", 0)).toMatch(/Refused: git checkout .*Never check out/);
			// The worker's landing push went through: no checkout holds the team branch.
			expect(resultOf("worker-1", 3)).not.toMatch(/error|refused/i);
			const g = (dir: string, ...a: string[]) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();
			expect(g(cwd, "show", `${c.branch}:reader.py`)).toBe("x = 1");
			// The hidden git command switched the worker's own checkout, not the user's.
			expect(g(join(c.runDir, "worktrees", "worker-1"), "symbolic-ref", "--short", "HEAD")).toBe("hidden-branch");
			expect(() => g(join(c.runDir, "worktrees", "verifier"), "symbolic-ref", "-q", "HEAD")).toThrow();
			expect(g(cwd, "symbolic-ref", "--short", "HEAD")).toBe("main");
			expect(g(cwd, "status", "--porcelain")).toBe("");
		} finally {
			hook = undefined;
			results = await c.stop();
		}
		// The user's checkout did not move. The hidden command's branch is in the repository the
		// worktrees share, outside the run's namespace, so the end-of-run check names it.
		expect(results?.checkout?.changes).toEqual(["branches, tags or the stash changed: hidden-branch (new)"]);
	}, 120_000);

	// A real Qwen3.5-9B run: the verifier tried the team branch as a folder, new branches and a
	// remote to reach the landed work, never signed off on it, and swarm_finish was refused.
	it("moves the verifier's detached checkout to the team branch's latest commit each time it is woken", async () => {
		const cwd = repo();
		const c = controller(cwd);
		const from = stub.requests.length;
		const mine = () => stub.requests.slice(from);
		const vwt = join(c.runDir, "worktrees", "verifier");
		const g = (dir: string, ...a: string[]) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();
		const wakeOf = (turn: number) =>
			JSON.stringify(mine().find((r) => r.member === "verifier" && r.turn === turn && r.step === 0)?.messages);
		hook = (r) => {
			if (r.member === "worker-1") return r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" };
			if (r.member !== "verifier") return undefined;
			return r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" };
		};
		try {
			await c.start();
			const base = g(cwd, "rev-parse", c.branch);
			await until(() => mine().some((r) => r.member === "verifier" && r.turn === 0), 30_000, "verifier's first turn");
			expect(wakeOf(0)).toContain(`Your checkout is now at ${base.slice(0, 7)}, the latest commit of`);
			await until(() => parked(c, "verifier"), 30_000, "verifier parked");
			// A worker lands test_case.py; the verifier changed a tracked file and left files of its own,
			// one of them at the path the landed commit now tracks.
			const landed = landFile(cwd, c.branch, "test_case.py", "landed test\n");
			writeFileSync(join(vwt, "README.md"), "verifier's edit\n");
			writeFileSync(join(vwt, "my_case.py"), "x\n");
			writeFileSync(join(vwt, "test_case.py"), "verifier's case\n");
			c.board.postSync("worker-1", { text: `Landed ${landed.slice(0, 7)}, @verifier please check` });
			await until(() => mine().some((r) => r.member === "verifier" && r.turn === 1), 30_000, "verifier woken");
			expect(wakeOf(1)).toContain(
				`Your checkout is now at ${landed.slice(0, 7)}, the latest commit of \`${c.branch}\`. Run the committed tests there as they are, and the program on a real input; a sign-off must name ${landed.slice(0, 7)}.`,
			);
			expect(g(vwt, "rev-parse", "HEAD")).toBe(landed);
			expect(() => g(vwt, "symbolic-ref", "-q", "HEAD")).toThrow();
			expect(readFileSync(join(vwt, "README.md"), "utf8")).toBe("hi\n");
			expect(readFileSync(join(vwt, "my_case.py"), "utf8")).toBe("x\n");
			expect(readFileSync(join(vwt, "test_case.py"), "utf8")).toBe("landed test\n");
			// What the forced checkout would have destroyed is in the verifier's scratch folder, and the
			// wake message says where.
			// In a fresh folder of the controller's, under the run's kept/, not in the verifier's scratch.
			const [name, ...more] = readdirSync(join(c.runDir, "kept", "verifier"));
			expect(more).toEqual([]);
			expect(name).toMatch(/^wake-2-/);
			const kept = join(c.runDir, "kept", "verifier", name!);
			expect(readFileSync(join(kept, "README.md"), "utf8")).toBe("verifier's edit\n");
			expect(readFileSync(join(kept, "test_case.py"), "utf8")).toBe("verifier's case\n");
			expect(existsSync(join(kept, "my_case.py"))).toBe(false);
			expect(wakeOf(1)).toContain(`were put in ${kept}: test_case.py, README.md.`);
			// Workers' wakes say nothing of it.
			expect(
				JSON.stringify(
					mine()
						.filter((r) => r.member === "worker-1" && r.step === 0)
						.map((r) => r.messages),
				),
			).not.toContain("Your checkout is now at");
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 90_000);

	it("tells the verifier and the board when its checkout could not follow the team branch", async () => {
		const cwd = repo();
		const c = controller(cwd);
		const from = stub.requests.length;
		const mine = () => stub.requests.slice(from);
		const vwt = join(c.runDir, "worktrees", "verifier");
		const g = (dir: string, ...a: string[]) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();
		const wakeOf = (turn: number) =>
			JSON.stringify(mine().find((r) => r.member === "verifier" && r.turn === turn && r.step === 0)?.messages);
		hook = (r) => {
			if (r.member === "worker-1") return r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" };
			if (r.member !== "verifier") return undefined;
			return r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" };
		};
		try {
			await c.start();
			await until(() => parked(c, "verifier"), 30_000, "verifier parked");
			const base = g(vwt, "rev-parse", "HEAD");
			const landed = landFile(cwd, c.branch, "test_case.py", "landed test\n");
			// Something holds the verifier's index: git cannot check out there.
			writeFileSync(join(g(vwt, "rev-parse", "--absolute-git-dir"), "index.lock"), "");
			c.board.postSync("worker-1", { text: `Landed ${landed.slice(0, 7)}, @verifier please check` });
			await until(() => mine().some((r) => r.member === "verifier" && r.turn === 1), 30_000, "verifier woken");
			expect(g(vwt, "rev-parse", "HEAD")).toBe(base);
			expect(wakeOf(1)).toContain(
				`Your checkout could not be moved to ${landed.slice(0, 7)}, the latest commit of \`${c.branch}\``,
			);
			expect(wakeOf(1)).toContain(`it is still at ${base.slice(0, 7)}. Run git checkout --detach ${c.branch} there`);
			const last = mine()
				.find((r) => r.member === "verifier" && r.turn === 1 && r.step === 0)!
				.messages.at(-1);
			expect(JSON.stringify(last)).not.toContain("Your checkout is now at");
			expect(
				c.board.entries.some(
					(e) =>
						e.kind === "system" &&
						e.text.startsWith(`@verifier's checkout could not follow \`${c.branch}\` to ${landed.slice(0, 7)}: `),
				),
			).toBe(true);
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 90_000);

	it("a handoff the verifier gets through swarm_wait mid-turn moves its checkout; a sign-off counts for the commit it was made at", async () => {
		const cwd = repo();
		const c = controller(cwd, {}, [], undefined, undefined, { finishGraceMs: 300 });
		const from = stub.requests.length;
		const mine = () => stub.requests.slice(from);
		const vwt = join(c.runDir, "worktrees", "verifier");
		const g = (dir: string, ...a: string[]) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();
		const resultAt = (step: number) =>
			JSON.stringify(
				mine()
					.find((r) => r.member === "verifier" && r.turn === 0 && r.step === step)
					?.messages.at(-1),
			);
		let b = "";
		let d = "";
		hook = (r) => {
			if (r.member === "worker-1") return r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" };
			if (r.member !== "verifier" || r.turn !== 0) return undefined;
			switch (r.step) {
				case 0:
					return { tool: "read_board" };
				case 1:
					// worker-1 lands B and hands it off while the verifier is still in its first turn.
					b = landFile(cwd, c.branch, "b.py", "b\n");
					c.board.postSync("worker-1", { text: `Landed ${b.slice(0, 7)}, @verifier please check` });
					return { tool: "swarm_wait" };
				case 2:
					// It runs something at B, then signs off on B.
					return { tool: "bash", args: { command: "cat b.py" } };
				case 3:
					return {
						tool: "post_message",
						args: { text: `Checked ${b.slice(0, 7)}. @coordinator signed off.`, kind: "result" },
					};
				case 4:
					// D lands; the verifier reads about it but its checkout stays at B.
					d = landFile(cwd, c.branch, "d.py", "d\n");
					c.board.postSync("worker-1", { text: `@coordinator landed ${d.slice(0, 7)} too` });
					return { tool: "read_board" };
				case 5:
					return {
						tool: "post_message",
						args: { text: `Checked ${d.slice(0, 7)}. @coordinator signed off.`, kind: "result" },
					};
				default:
					return { tool: "swarm_wait" };
			}
		};
		try {
			await c.start();
			await until(() => mine().some((r) => r.member === "verifier" && r.step === 6), 30_000, "verifier's last step");
			// The same-turn handoff moved the checkout to B and said so.
			expect(resultAt(2)).toContain("not parked");
			expect(resultAt(2)).toContain(`Your checkout is now at ${b.slice(0, 7)}, the latest commit of`);
			expect(c.snapshot().members.find((m) => m.id === "verifier")!.wakes).toBe(1);
			// Its sign-off was made at the team head, after a command ran there: nothing to add.
			expect(resultAt(4)).not.toContain("does not count");
			// Reading about D mid-turn says the checkout is behind; a sign-off naming D from B does not count.
			expect(resultAt(5)).toContain(`Your checkout is at ${b.slice(0, 7)}, not at ${d.slice(0, 7)}`);
			expect(resultAt(6)).toContain(`so this sign-off does not count for ${d.slice(0, 7)}`);
			expect(g(vwt, "rev-parse", "HEAD")).toBe(b);
			await until(() => parked(c, "verifier"), 30_000, "verifier parked");
			const r = (await c.finish("Verified")) as FinishRefusal;
			expect(r.refused).toContain(
				`was posted with its checkout at ${b.slice(0, 7)}, so it covers that commit, not ${d.slice(0, 7)}`,
			);
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 90_000);

	it("a refresh never runs during the verifier's other calls, and a sign-off is credited only to a commit it tested", async () => {
		// From review: with Pi running a batch's calls together, swarm_wait moved the checkout to B
		// while a bash in the same batch was testing A, the bash then read B's HEAD, and a sign-off on B
		// passed although B's test fails.
		const cwd = repo();
		const c = controller(cwd, {}, [], undefined, undefined, { finishGraceMs: 300 });
		const from = stub.requests.length;
		const mine = () => stub.requests.slice(from);
		const vwt = join(c.runDir, "worktrees", "verifier");
		const g = (dir: string, ...a: string[]) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();
		const test = "sh test.sh && echo TEST-PASSED || echo TEST-FAILED; sleep 1; echo HEAD=$(git rev-parse HEAD)";
		let a = "";
		let b = "";
		hook = (r) => {
			if (r.member === "worker-1") return r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" };
			if (r.member !== "verifier") return undefined;
			if (r.turn === 0) return r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" };
			if (r.turn !== 1) return { tool: "swarm_wait" };
			switch (r.round) {
				case 0:
					return { tool: "read_board" };
				case 1:
					// B, whose test fails, lands and is handed off; in one batch the verifier tests A and waits.
					b = landFile(cwd, c.branch, "test.sh", "exit 1\n");
					c.board.postSync("worker-1", { text: `Landed ${b.slice(0, 7)}, @verifier please check` });
					return { batch: [{ tool: "bash", args: { command: test } }, { tool: "swarm_wait" }] };
				case 2:
					return {
						tool: "post_message",
						args: { text: `Tests pass on ${b.slice(0, 7)}. @coordinator signed off.`, kind: "result" },
					};
				default:
					return { tool: "swarm_wait" };
			}
		};
		try {
			await c.start();
			await until(() => parked(c, "verifier"), 30_000, "verifier parked");
			// A, whose test passes, lands; the verifier is woken at A.
			a = landFile(cwd, c.branch, "test.sh", "exit 0\n");
			c.board.postSync("worker-1", { text: `Landed ${a.slice(0, 7)}, @verifier please check` });
			const verifier = (round: number) =>
				mine().find((r) => r.member === "verifier" && r.turn === 1 && r.round === round);
			await until(() => verifier(3) !== undefined, 30_000, "the verifier's sign-off");
			const batch = JSON.stringify(verifier(2)?.messages.slice(-2));
			// The bash ran to its end at A: its test passed there and it read A's HEAD, not B's.
			expect(batch).toContain("TEST-PASSED");
			expect(batch).toContain(`HEAD=${a}`);
			expect(batch).not.toContain(`HEAD=${b}`);
			// Then swarm_wait moved the checkout to B, and said so.
			expect(batch).toContain(`Your checkout is now at ${b.slice(0, 7)}`);
			expect(g(vwt, "rev-parse", "HEAD")).toBe(b);
			// Signing off on B without running anything there is not credited, and the verifier is told.
			expect(JSON.stringify(verifier(3)?.messages.at(-1))).toContain(
				`Your checkout moved to ${b.slice(0, 7)} after your last command ran`,
			);
			await until(() => parked(c, "verifier"), 30_000, "verifier parked again");
			const r = (await c.finish("Verified")) as FinishRefusal;
			expect(r.refused).toContain(
				`none of its commands ran there after its checkout moved to it, so ${b.slice(0, 7)} was not tested`,
			);
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 90_000);

	it("a verifier with a worktree of its own signs off on the head it tested there, and the run finishes", async () => {
		const cwd = repo();
		const p = plan();
		p.members = p.members.map((m) =>
			m.id === "verifier" ? { ...m, workspace: { kind: "worktree", branch: "swarm/verifier" } } : m,
		);
		const c = controller(cwd, {}, [], undefined, undefined, { finishGraceMs: 300, plan: p });
		const from = stub.requests.length;
		const mine = () => stub.requests.slice(from);
		let b = "";
		hook = (r) => {
			if (r.member === "worker-1") return r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" };
			if (r.member !== "verifier") return undefined;
			if (r.turn !== 1) return r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" };
			switch (r.round) {
				case 0:
					return { tool: "read_board" };
				case 1:
					// Bring its own branch up to the team head, and run the test there.
					return {
						tool: "bash",
						args: {
							command:
								'git merge -q --ff-only "$PI_SWARM_TEAM_BRANCH" && sh test.sh && echo B_TEST_PASS; echo HEAD=$(git rev-parse HEAD)',
						},
					};
				case 2:
					return {
						tool: "post_message",
						args: { text: `Tests pass on ${b.slice(0, 7)}. @coordinator signed off.`, kind: "result" },
					};
				default:
					return { tool: "swarm_wait" };
			}
		};
		try {
			await c.start();
			await until(() => parked(c, "verifier"), 30_000, "verifier parked");
			b = landFile(cwd, c.branch, "test.sh", "exit 0\n");
			c.board.postSync("worker-1", { text: `Landed ${b.slice(0, 7)}, @verifier please check` });
			const verifier = (round: number) =>
				mine().find((r) => r.member === "verifier" && r.turn === 1 && r.round === round);
			await until(() => verifier(3) !== undefined, 30_000, "the verifier's sign-off");
			const ran = JSON.stringify(verifier(2)?.messages.at(-1));
			expect(ran).toContain("B_TEST_PASS");
			expect(ran).toContain(`HEAD=${b}`);
			expect(JSON.stringify(verifier(3)?.messages.at(-1))).not.toContain("does not count");
			await until(() => parked(c, "verifier"), 30_000, "verifier parked again");
			expect(((await c.finish("Verified")) as RunResults).outcome).toBe("done");
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 90_000);

	it("warns at the end of a run when the user's checkout changed", async () => {
		const cwd = repo();
		const c = controller(cwd);
		const g = (...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8" }).trim();
		const head = g("rev-parse", "HEAD");
		await c.start();
		// Whatever moved it (a command the guardrail could not see, the coordinator or the user), it is reported.
		g("checkout", "-q", "-b", "temp-main");
		writeFileSync(join(cwd, "test_wordcount.py"), "x\n");
		const results = await c.stop();
		expect(results.checkout?.changes).toEqual([
			"HEAD moved from branch main to branch temp-main",
			"new or changed: test_wordcount.py",
		]);
		expect(results.checkout?.before).toMatchObject({ branch: "main", head, status: "", files: {} });
		const warning = c.board.entries.at(-1)!;
		expect(warning.kind).toBe("system");
		expect(warning.text).toMatch(
			/^⚠ Your checkout at .* changed during the run: HEAD moved from branch main to branch temp-main; new or changed: test_wordcount.py\. .*git switch main/,
		);
	}, 90_000);

	it("sees further edits to files that were already uncommitted, staging, and config and branch changes", async () => {
		const cwd = repo();
		const g = (...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8" }).trim();
		// The user starts the run with work in progress: an edited file, a staged one and an untracked one.
		const tracked = g("ls-files").split("\n")[0]!;
		writeFileSync(join(cwd, tracked), "user's edit\n");
		writeFileSync(join(cwd, "notes.txt"), "user's notes\n");
		writeFileSync(join(cwd, "staged.txt"), "one\n");
		g("add", "staged.txt");
		g("branch", "side");
		const c = controller(cwd);
		await c.start();
		writeFileSync(join(cwd, tracked), "overwritten\n");
		writeFileSync(join(cwd, "notes.txt"), "overwritten\n");
		g("remote", "add", "main", "../elsewhere.git");
		g("update-ref", "refs/heads/side", g("commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "on side"));
		const results = await c.stop();
		expect(results.checkout?.changes).toEqual([
			`changed again (it was already uncommitted): ${[tracked, "notes.txt"].sort().join(", ")}`,
			"the repository's config (.git/config) changed: check it with git config --list --local",
			expect.stringMatching(/^branches, tags or the stash changed: side \(\w{7} to \w{7}\)$/),
		]);
		// The run's own branches are not the user's: they are not reported.
		expect(results.checkout?.changes.join(" ")).not.toContain("swarm/");
	}, 90_000);

	it("sees a staged file staged again with new contents", async () => {
		const cwd = repo();
		const g = (...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8" }).trim();
		writeFileSync(join(cwd, "staged.txt"), "one\n");
		g("add", "staged.txt");
		const c = controller(cwd);
		await c.start();
		writeFileSync(join(cwd, "staged.txt"), "two\n");
		g("add", "staged.txt");
		const results = await c.stop();
		expect(results.checkout?.changes).toEqual(["changed again (it was already uncommitted): staged.txt"]);
	}, 90_000);

	it("a coordinator already mid-turn holds its slot before members start", async () => {
		const cwd = repo();
		const c = controller(cwd, { maxActiveTurns: 1 });
		const from = stub.requests.length;
		c.setCoordinatorBusy(true);
		try {
			await c.start();
			await sleep(1500);
			expect(stub.requests.length).toBe(from);
			expect(c.snapshot().members.every((m) => m.wakes === 0)).toBe(true);
			c.setCoordinatorBusy(false);
			await until(() => c.snapshot().members.find((m) => m.id === "worker-1")!.wakes === 1, 20_000, "wake");
		} finally {
			await c.stop();
		}
	}, 60_000);

	it("coordinator wakes wait for a free turn and respect the budget", async () => {
		// Budget: a mention of the coordinator is held like any other wake.
		const held: BoardEntry[] = [];
		const b = controller(repo(), { budgetUsd: 0.000001 }, held);
		await b.start();
		b.board.postSync("worker-1", { text: "@coordinator a question" });
		await sleep(300);
		expect(held).toEqual([]);
		expect(b.board.entries.some((e) => e.text.startsWith("budget:"))).toBe(true);
		// Nor do posts that arrive while the coordinator is mid-turn, once that turn ends.
		b.setCoordinatorBusy(true);
		b.board.postSync("verifier", { text: "@coordinator another" });
		b.setCoordinatorBusy(false);
		await sleep(300);
		expect(held).toEqual([]);
		await b.stop();

		// Turn limit: with one turn allowed, the coordinator is woken only when no member runs,
		// and its reserved slot holds member wakes until its turn settles.
		const seen: { trigger: boolean; busyChildren: number }[] = [];
		let c: SwarmController | undefined;
		c = controller(repo(), { maxActiveTurns: 1 }, [], (_e, o) => {
			const busy = c!
				.snapshot()
				.members.filter((m) => m.role !== "coordinator" && (m.state === "working" || m.state === "tool"));
			seen.push({ trigger: o.triggerTurn, busyChildren: busy.length });
		});
		hook = (r) => {
			if (r.member === "worker-1" && r.step === 0 && r.turn === 0) return { tool: "read_board", delayMs: 1500 };
			return r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" };
		};
		try {
			await c.start();
			await until(
				() => c!.snapshot().members.find((m) => m.id === "worker-1")!.state === "working",
				20_000,
				"w1 working",
			);
			c.board.postSync("worker-1", { text: "@coordinator quick question" });
			await sleep(300);
			expect(seen).toEqual([]);
			await until(() => seen.length > 0, 30_000, "coordinator wake");
			expect(seen[0]).toEqual({ trigger: true, busyChildren: 0 });
			const wakes = c.snapshot().members.find((m) => m.id === "worker-1")!.wakes;
			c.board.postSync("verifier", { text: "@worker-1 one more" });
			await sleep(1000);
			expect(c.snapshot().members.find((m) => m.id === "worker-1")!.wakes).toBe(wakes);
			c.setCoordinatorBusy(false);
			await until(() => c!.snapshot().members.find((m) => m.id === "worker-1")!.wakes === wakes + 1, 20_000, "rewake");
			// Posts that arrive while the coordinator is mid-turn wait for the turn to end, then are
			// admitted like any wake: with one slot, a member queued behind them waits too.
			await until(
				() => c!.snapshot().members.every((m) => m.state !== "working" && m.state !== "tool"),
				20_000,
				"idle",
			);
			const n = seen.length;
			c.setCoordinatorBusy(true);
			c.board.postSync("verifier", { text: "@coordinator fyi" });
			c.board.postSync("verifier", { text: "@worker-1 and another" });
			await sleep(1000);
			expect(seen.length).toBe(n);
			const before = c.snapshot().members.find((m) => m.id === "worker-1")!.wakes;
			c.setCoordinatorBusy(false);
			expect(seen.slice(n)).toEqual([{ trigger: true, busyChildren: 0 }]);
			await sleep(1000);
			expect(c.snapshot().members.find((m) => m.id === "worker-1")!.wakes).toBe(before);
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 120_000);

	describe("the coordinator's usage after the run ends", () => {
		const session = { costUsd: 0 };
		const usage = (): Usage => ({ ...ZERO_USAGE, costUsd: session.costUsd });
		const recorded = (c: SwarmController) =>
			JSON.parse(readFileSync(join(c.board.dir, "results.json"), "utf8")).members.coordinator.costUsd;

		it("ended with the coordinator idle: later chat changes nothing", async () => {
			session.costUsd = 0.25;
			const c = controller(repo(), { budgetUsd: 0.000001 }, [], undefined, usage);
			await c.start();
			await c.stop("Time limit reached");
			expect(recorded(c)).toBe(0.25);
			// An unrelated turn afterwards grows the session and reports its responses.
			c.setCoordinatorBusy(true);
			session.costUsd = 1.15;
			c.recordCoordinatorUsage({ ...ZERO_USAGE, input: 900, costUsd: 0.9 });
			c.setCoordinatorBusy(false);
			expect(recorded(c)).toBe(0.25);
			expect(c.results!.members.coordinator!.costUsd).toBe(0.25);
			expect(c.spent()).toBe(0.25);
		}, 60_000);

		it("ended mid-turn: that turn counts until it settles, nothing after", async () => {
			session.costUsd = 0.25;
			const c = controller(repo(), { budgetUsd: 0.000001 }, [], undefined, usage);
			await c.start();
			c.setCoordinatorBusy(true);
			await c.stop("Time limit reached");
			session.costUsd = 0.5;
			c.recordCoordinatorUsage({ ...ZERO_USAGE, costUsd: 0.25 });
			expect(recorded(c)).toBe(0.5);
			c.setCoordinatorBusy(false);
			session.costUsd = 1.4;
			c.setCoordinatorBusy(true);
			c.recordCoordinatorUsage({ ...ZERO_USAGE, costUsd: 0.9 });
			expect(recorded(c)).toBe(0.5);
		}, 60_000);
	});

	it("removes clean worktrees on stop and keeps the branch", async () => {
		const cwd = repo();
		const c = controller(cwd, { budgetUsd: 0.000001 });
		await c.start();
		// The budget is too small for any turn: wakes are held and a notice is posted.
		await until(() => c.board.entries.some((e) => e.text.startsWith("budget:")), 10_000, "budget notice");
		expect(c.snapshot().members.every((m) => m.wakes === 0)).toBe(true);
		const results = await c.stop();
		expect(results.outcome).toBe("stopped");
		// worker-1's clean worktree and the verifier's scratch checkout.
		expect(results.worktrees.removed).toHaveLength(2);
		const branch = c.plan.members.find((m) => m.id === "worker-1")!.workspace.branch!;
		expect(branch).toBe(`swarm/${c.runId}/worker-1`);
		expect(execFileSync("git", ["branch", "--list", branch], { cwd }).toString()).toContain(branch);
	}, 60_000);

	it("a second run branches from the current main, even after a dirty teardown", async () => {
		const cwd = repo();
		const a = controller(cwd, { budgetUsd: 0.000001 });
		await a.start();
		writeFileSync(join(a.runDir, "worktrees", "worker-1", "draft.py"), "x = 1\n");
		expect((await a.stop()).worktrees.kept).toHaveLength(1);
		// main moves on after run A.
		writeFileSync(join(cwd, "later.txt"), "later\n");
		execFileSync("git", ["add", "."], { cwd });
		execFileSync("git", ["commit", "-qm", "later"], { cwd });
		const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd }).toString().trim();
		const b = controller(cwd, { budgetUsd: 0.000001 });
		await b.start();
		try {
			expect(b.runId).not.toBe(a.runId);
			const wt = join(b.runDir, "worktrees", "worker-1");
			expect(execFileSync("git", ["rev-parse", "HEAD"], { cwd: wt }).toString().trim()).toBe(head);
			// Run A's dirty edit is untouched.
			expect(readFileSync(join(a.runDir, "worktrees", "worker-1", "draft.py"), "utf8")).toBe("x = 1\n");
		} finally {
			await b.stop();
		}
	}, 60_000);

	it("an invalid executable fails start promptly instead of hanging", async () => {
		const cwd = repo();
		const c = track(
			new SwarmController({
				cwd,
				plan: plan(),
				policy: { ...DEFAULT_POLICY },
				pi: { command: join(cwd, "no-such-pi"), args: [] },
				memberExtension: MEMBER_EXT,
				env: { HOME: home, PI_CODING_AGENT_DIR: join(home, ".pi", "agent") },
			}),
		);
		const t0 = Date.now();
		await expect(c.start()).rejects.toThrow(/Could not start/);
		expect(Date.now() - t0).toBeLessThan(10_000);
		expect(existsSync(join(c.runDir, "worktrees", "worker-1"))).toBe(false);
		expect(JSON.parse(readFileSync(join(c.runDir, "results.json"), "utf8")).outcome).toBe("failed");
	}, 30_000);

	it("a partial start failure stops the healthy sibling and cleans up", async () => {
		const cwd = repo();
		const c = track(
			new SwarmController({
				cwd,
				plan: plan(),
				policy: { ...DEFAULT_POLICY },
				pi: (m) =>
					m.id === "verifier"
						? { command: join(cwd, "no-such-pi"), args: [] }
						: { command: process.execPath, args: [CLI] },
				memberExtension: MEMBER_EXT,
				env: { HOME: home, PI_CODING_AGENT_DIR: join(home, ".pi", "agent"), HF_TOKEN: "stub-token", PI_OFFLINE: "1" },
			}),
		);
		await expect(c.start()).rejects.toThrow(/@verifier/);
		const w1 = c.snapshot().members.find((m) => m.id === "worker-1")!;
		expect(["stopped", "killed"]).toContain(w1.state);
		expect(existsSync(join(c.runDir, "worktrees", "worker-1"))).toBe(false);
		expect(JSON.parse(readFileSync(join(c.runDir, "results.json"), "utf8")).outcome).toBe("failed");
	}, 60_000);

	it("tears down on a failed spawn and records the failure", async () => {
		const cwd = repo();
		const c = track(
			new SwarmController({
				cwd,
				plan: plan(),
				policy: { ...DEFAULT_POLICY },
				pi: { command: process.execPath, args: [join(cwd, "missing-cli.js")] },
				memberExtension: MEMBER_EXT,
				env: { HOME: home, PI_CODING_AGENT_DIR: join(home, ".pi", "agent") },
			}),
		);
		await expect(c.start()).rejects.toThrow(/Could not start/);
		expect(existsSync(join(c.runDir, "worktrees", "worker-1"))).toBe(false);
		expect(JSON.parse(readFileSync(join(c.runDir, "results.json"), "utf8")).outcome).toBe("failed");
	}, 30_000);

	it("members get the SWARM.md prompt, tool texts and a shared branch; results count posts and silence", async () => {
		const cwd = repo();
		writeFileSync(join(cwd, "SWARM.md"), "## tool: read_board\n\nCatch up on the board (project text).\n");
		const c = controller(cwd, { board: { maxLen: 30, wake: ["mention"] } });
		const from = stub.requests.length;
		const mine = () => stub.requests.slice(from);
		hook = (r) => {
			if (r.member === "worker-1") {
				if (r.step === 0) return { tool: "read_board" };
				if (r.step === 1) return { tool: "post_message", args: { text: "x".repeat(40) } };
				if (r.step === 2) return { tool: "post_message", args: { text: "landed abc @verifier" } };
				return { tool: "swarm_wait" };
			}
			if (r.member === "verifier") return r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" };
			return undefined;
		};
		let results: Awaited<ReturnType<typeof c.stop>> | undefined;
		try {
			await c.start();
			expect(execFileSync("git", ["branch", "--list", c.branch], { cwd }).toString()).toContain(c.branch);
			await until(() => mine().some((r) => r.member === "worker-1" && r.step === 3), 30_000, "worker parks");
			// The mention reaches the verifier as a wake after it parks, or handed over in the turn it was
			// still finishing: either way a later request of its carries the post.
			await until(
				() => mine().some((r) => r.member === "verifier" && JSON.stringify(r.messages).includes("landed abc")),
				30_000,
				"the verifier to get the post",
			);
			const first = mine().find((r) => r.member === "worker-1")!;
			expect(first.system).toContain(`git push . HEAD:${c.branch}`);
			expect(first.system).toContain("Your brief: Build reader.py");
			expect(first.tools.find((t) => t.name === "read_board")?.description).toBe(
				"Catch up on the board (project text).",
			);
			expect(first.lastUser).toContain("New posts for you on the swarm board");
			expect(first.lastUser).toContain("claim your piece");
			// The over-long post comes back as a tool error naming the limit.
			const afterLong = mine().find((r) => r.member === "worker-1" && r.step === 2)!;
			expect(JSON.stringify(afterLong.messages.at(-1))).toContain("the board allows 30");
		} finally {
			hook = undefined;
			results = await c.stop();
		}
		expect(results.members["worker-1"]).toMatchObject({ posts: 1, reads: 1 });
		expect(results.members.verifier?.posts).toBe(0);
		expect(results.silent).toEqual(["verifier"]);
		expect(results.branch.name).toBe(c.branch);
		expect(results.prompts.sources.at(-1)).toBe(join(cwd, "SWARM.md"));
		expect(results.members["worker-1"]?.toolErrors).toBe(1);
	}, 90_000);

	it("a timed run refuses swarm_finish before the time warning, unless a blocker is named", async () => {
		const cwd = repo();
		// `now` is the monotonic clock the time limit runs on; `wall` is wall time, which can step.
		let now = 1_000;
		let wall = Date.now();
		// A task's own keep-going section that states the finish rule: it must get the timed rule.
		const prompts = loadPrompts(cwd);
		prompts.sections["keep-going"] = "There is still time left, so do not stop yet. {{finish}}";
		const make = () =>
			track(
				new SwarmController({
					cwd,
					plan: plan(),
					policy: { ...DEFAULT_POLICY, timeLimitMinutes: 20, warnMinutes: 5 },
					pi: { command: process.execPath, args: [CLI] },
					memberExtension: MEMBER_EXT,
					env: { HOME: home, PI_CODING_AGENT_DIR: join(home, ".pi", "agent"), HF_TOKEN: "stub-token", PI_OFFLINE: "1" },
					monitorIntervalMs: 300,
					clock: () => wall,
					monotonic: () => now,
					prompts,
				}),
			);
		hook = () => ({ tool: "swarm_wait" });
		const c: SwarmController = make();
		try {
			await c.start();
			// The coordinator is told the time left, and one finish rule: the old sign-off rule is gone.
			const prompt = c.coordinatorPrompt();
			expect(prompt).toContain("This run has a time budget: about 20 minutes remain.");
			expect(prompt).toContain("Call swarm_finish only in the last 5 minutes");
			expect(prompt).not.toContain("Call swarm_finish when");
			// So do the board posts that wake it.
			expect(c.coordinatorWake()).toContain("This run has a time budget: about 20 minutes remain.");
			// Before the finish window, a sign-off is not a reason to finish yet.
			expect(c.coordinatorWake()).toContain(
				"sign-off on the latest commit of `" +
					c.branch +
					"`, do not call swarm_finish yet: hand out the next improvement or end your turn, and finish in the last 5 minutes.",
			);
			expect(c.coordinatorWake()).not.toContain("call swarm_finish now");
			expect(c.timeLeftMs()).toBe(20 * 60_000);
			// A wall-clock step (NTP, suspend, a manual change) moves neither the deadline nor the window.
			wall += 60 * 60_000;
			expect(c.timeLeftMs()).toBe(20 * 60_000);
			wall -= 2 * 60 * 60_000;
			expect(c.timeLeftMs()).toBe(20 * 60_000);

			// Verifier signed off at minute 8 (kernels-pilot-3 stopped at 7.7): refused, with keep-going.
			now += 8 * 60_000;
			const refused = await c.finish("All 10 kernels landed and verified");
			expect(refused).toEqual({
				refused: expect.stringContaining("swarm_finish refused: about 12 of the run's 20 minutes remain"),
			});
			const keep = (refused as { refused: string }).refused;
			expect(keep).toContain("There is still time left, so do not stop yet.");
			// {{finish}} in keep-going is the timed rule, with the time left, not the untimed sign-off rule.
			expect(keep).toContain("This run has a time budget: about 12 minutes remain.");
			expect(keep).not.toContain("Call swarm_finish when");
			expect(c.results).toBeUndefined();
			expect(c.snapshot().members.every((m) => m.state !== "stopped")).toBe(true);
			// The same early refusal twice in one turn ends the turn.
			expect(await c.finish("All 10 kernels landed and verified")).toEqual({
				refused: expect.stringContaining("swarm_finish refused again; your turn ends here: about 12 of"),
				endTurn: true,
			});

			// In the last 5 minutes it is accepted, with no blocker, and the wake says to finish.
			now += 8 * 60_000;
			expect(c.coordinatorWake()).toContain(`sign-off on the latest commit of \`${c.branch}\`, call swarm_finish now.`);
			land(c, cwd);
			const done = (await c.finish("Verified at abc123")) as RunResults;
			expect(done.outcome).toBe("done");
			expect(done.earlyFinish).toBeUndefined();
		} finally {
			hook = undefined;
			await c.stop();
		}

		// A stated blocker ends a run early, and the board and results.json say why.
		now = 1_000;
		hook = () => ({ tool: "swarm_wait" });
		const d: SwarmController = make();
		try {
			await d.start();
			now += 3 * 60_000;
			const early = (await d.finish("Stopped", "the provider returns 503 for every request")) as RunResults;
			expect(early.outcome).toBe("done");
			expect(early.earlyFinish).toEqual({
				minutesLeft: 17,
				unmet: [`No member has landed a commit on \`${d.branch}\` yet.`],
				blocker: "the provider returns 503 for every request",
			});
			const note = d.board.entries.find((e) => e.from === "system" && e.text.includes("finished early"));
			expect(note?.text).toBe(
				"@coordinator finished early, with about 17 minutes left, for a blocker: the provider returns 503 for every request",
			);
			expect(JSON.parse(readFileSync(join(d.runDir, "results.json"), "utf8")).earlyFinish.blocker).toMatch(/503/);
		} finally {
			hook = undefined;
			await d.stop();
		}
	}, 90_000);

	it("without a time limit, swarm_finish works as before: once the verifier signs off", async () => {
		const cwd = repo();
		hook = () => ({ tool: "swarm_wait" });
		const c: SwarmController = track(
			new SwarmController({
				cwd,
				plan: plan(),
				policy: { ...DEFAULT_POLICY },
				pi: { command: process.execPath, args: [CLI] },
				memberExtension: MEMBER_EXT,
				env: { HOME: home, PI_CODING_AGENT_DIR: join(home, ".pi", "agent"), HF_TOKEN: "stub-token", PI_OFFLINE: "1" },
				monitorIntervalMs: 300,
			}),
		);
		try {
			await c.start();
			expect(c.timeLeftMs()).toBeUndefined();
			// In kernels-pilot-3 the coordinator checked the shared branch out, and members' pushes to it were refused.
			expect(c.coordinatorPrompt()).toContain("never check it out where members push");
			expect(c.coordinatorPrompt()).toContain(
				`Call swarm_finish when @verifier has signed off on a commit of \`${c.branch}\`, saying which commit.`,
			);
			// The posts that wake the coordinator carry the same rule and the next action.
			const wake = c.coordinatorWake();
			expect(wake).toContain(
				`Call swarm_finish when @verifier has signed off on a commit of \`${c.branch}\`, saying which commit.`,
			);
			expect(wake).toContain(
				`If a post above is @verifier's sign-off on the latest commit of \`${c.branch}\`, call swarm_finish now. If it lists failures, @mention their owner with them.`,
			);
			land(c, cwd);
			expect(((await c.finish("done")) as RunResults).outcome).toBe("done");
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 60_000);

	it("a timed run sends the time warning, keep-going and final round, then stops itself", async () => {
		const cwd = repo();
		const mentions: BoardEntry[] = [];
		const events: string[] = [];
		const c: SwarmController = track(
			new SwarmController({
				cwd,
				plan: plan(),
				policy: { ...DEFAULT_POLICY, timeLimitMinutes: 0.08, warnMinutes: 0.03, keepGoing: true },
				pi: { command: process.execPath, args: [CLI] },
				memberExtension: MEMBER_EXT,
				env: { HOME: home, PI_CODING_AGENT_DIR: join(home, ".pi", "agent"), HF_TOKEN: "stub-token", PI_OFFLINE: "1" },
				monitorIntervalMs: 300,
				onMemberEvent: (id, e) => events.push(`${id}:${e.type}`),
				onCoordinatorMention: (e, o) => {
					mentions.push(...e);
					if (o.triggerTurn) setTimeout(() => c.setCoordinatorBusy(false), 0);
				},
			}),
		);
		hook = (r) => (r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" });
		try {
			await c.start();
			await until(() => c.results !== undefined, 30_000, "the run to stop itself");
		} finally {
			hook = undefined;
			await c.stop();
		}
		const system = c.board.entries.filter((e) => e.from === "system").map((e) => e.text);
		expect(system.some((t) => t.startsWith("There is still time left"))).toBe(true);
		expect(system.some((t) => /^About \d+ minutes remain/.test(t))).toBe(true);
		expect(system.some((t) => t.startsWith("The run is ending"))).toBe(true);
		expect(mentions.some((e) => e.text.startsWith("There is still time left"))).toBe(true);
		expect(c.results).toMatchObject({ outcome: "stopped", summary: "Time limit reached" });
		// onMemberEvent sees every member's RPC events.
		expect(events).toContain("worker-1:agent_settled");
		expect(events).toContain("verifier:tool_execution_end");
	}, 60_000);

	it("swarm_finish is refused until a commit lands and the verifier reports on it; a repeat in one turn ends the turn", async () => {
		const cwd = repo();
		const c = controller(cwd, {}, [], undefined, undefined, { finishGraceMs: 300 });
		try {
			await c.start();
			await until(() => c.snapshot().members.every((m) => m.state !== "working" && m.state !== "tool"), 30_000, "park");
			const first = (await c.finish("All landed and verified")) as FinishRefusal;
			expect(first.refused).toMatch(/^swarm_finish refused: the work is not done yet/);
			expect(first.refused).toContain(`No member has landed a commit on \`${c.branch}\` yet.`);
			expect(first.endTurn).toBeUndefined();
			// The same call again in the same coordinator turn: nothing can have changed, so the turn ends.
			const again = (await c.finish("All landed and verified")) as FinishRefusal;
			expect(again.refused).toMatch(/refused again, and nothing has changed/);
			expect(again.endTurn).toBe(true);
			// A commit without a report since.
			const a = land(c, cwd, false);
			const unverified = (await c.finish("All landed and verified")) as FinishRefusal;
			expect(unverified.refused).toContain(
				`@verifier has not signed off on the last commit of \`${c.branch}\` (${a.slice(0, 7)}): a sign-off is a post to @coordinator with kind result that names ${a.slice(0, 7)}, made while its checkout is at ${a.slice(0, 7)}`,
			);
			// A report on commit A does not cover commit B, landed after it; nor do posts that are not reports.
			signOff(c, a, `Checked ${a.slice(0, 7)}. @coordinator signed off.`);
			const b = land(c, cwd, false);
			c.board.postSync("verifier", { text: `@worker-1 is ${b.slice(0, 7)} ready for me?` });
			c.board.postSync("verifier", { text: "@coordinator still checking, all good so far" });
			// A status or question to the coordinator naming the latest commit is not a sign-off either.
			c.board.postSync("verifier", { text: `@coordinator should I test ${b.slice(0, 7)} on big files too?` });
			expect(((await c.finish("Verified")) as FinishRefusal).refused).toContain(b.slice(0, 7));
			// A sign-off that names B, made from a checkout still at A, covers A (as in a real run, where
			// the verifier signed off on a commit it had checked out itself).
			c.board.postSync("verifier", { text: `Checked ${b.slice(0, 7)}. @coordinator signed off.`, kind: "result" });
			expect(((await c.finish("Verified")) as FinishRefusal).refused).toMatch(
				new RegExp(
					`its last sign-off \\(#\\d+\\) was posted with its checkout at ${a.slice(0, 7)}, so it covers that commit, not ${b.slice(0, 7)}`,
				),
			);
			// Made at B but naming no commit: refused too.
			signOff(c, b, "@coordinator all checked, signed off.");
			expect(((await c.finish("Verified")) as FinishRefusal).refused).toContain("was made at");
			signOff(c, b, `Checked ${b.slice(0, 7)}. @coordinator signed off.`);
			expect(((await c.finish("Verified")) as RunResults).outcome).toBe("done");
		} finally {
			await c.stop();
		}
	}, 90_000);

	it("swarm_finish is refused while a member's turn is in progress, and the coordinator is told when all have ended", async () => {
		const cwd = repo();
		const mentions: BoardEntry[] = [];
		const c = controller(cwd, {}, mentions, undefined, undefined, { finishGraceMs: 300 });
		hook = (r) => {
			if (r.member !== "worker-1") return undefined;
			if (r.turn === 1 && r.step === 0) return { tool: "bash", args: { command: "sleep 2" } };
			return undefined;
		};
		try {
			await c.start();
			await until(() => c.snapshot().members.every((m) => m.state !== "working" && m.state !== "tool"), 30_000, "park");
			land(c, cwd);
			c.post({ text: "@worker-1 one more case" });
			await until(() => c.snapshot().members.find((m) => m.id === "worker-1")!.state === "tool", 20_000, "bash");
			const r = (await c.finish("Verified")) as FinishRefusal;
			expect(r.refused).toContain("@worker-1 is still working (a turn is in progress).");
			await until(
				() => mentions.some((e) => e.from === "system" && e.text.startsWith("Every member has ended its turn")),
				20_000,
				"idle wake",
			);
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 90_000);

	it("only one swarm_finish is accepted, even two at once", async () => {
		const cwd = repo();
		const c = controller(cwd, {}, [], undefined, undefined, { finishGraceMs: 300 });
		try {
			await c.start();
			await until(() => c.snapshot().members.every((m) => m.state !== "working" && m.state !== "tool"), 30_000, "park");
			land(c, cwd);
			const both = await Promise.all([c.finish("first"), c.finish("second")]);
			expect(both.filter((r) => "outcome" in r)).toHaveLength(1);
			expect((both.find((r) => "refused" in r) as FinishRefusal).refused).toMatch(/already called/);
			expect((await c.finish("third")) as FinishRefusal).toMatchObject({
				refused: expect.stringMatching(/already called/),
			});
			expect(c.board.entries.filter((e) => e.from === "coordinator" && e.kind === "result").map((e) => e.text)).toEqual(
				["first"],
			);
			expect(c.board.entries.filter((e) => e.from === "system" && /^done · /.test(e.text))).toHaveLength(1);
		} finally {
			await c.stop();
		}
	}, 90_000);

	it("a finish lets a member's turn in progress end instead of aborting it mid-command", async () => {
		const cwd = repo();
		const c = controller(cwd, {}, [], undefined, undefined, { finishGraceMs: 8_000 });
		hook = (r) => {
			if (r.member !== "worker-1") return undefined;
			if (r.step === 0) return { tool: "bash", args: { command: "sleep 1.5 && echo late > late.txt" } };
			return { tool: "swarm_wait" };
		};
		try {
			await c.start();
			await until(() => c.snapshot().members.find((m) => m.id === "worker-1")!.state === "tool", 30_000, "bash");
			const r = (await c.finish("Stopped", "the provider is down")) as RunResults;
			expect(r.outcome).toBe("done");
			expect(existsSync(join(c.runDir, "worktrees", "worker-1", "late.txt"))).toBe(true);
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 90_000);

	const folderPlan = (): SwarmPlan => {
		const p = plan();
		return {
			...p,
			noGit: true,
			members: p.members.map((m) =>
				m.role === "worker" || m.role === "verifier" ? { ...m, workspace: { kind: "folder" as const } } : m,
			),
		};
	};

	it("outside a repository, members work in their own folders, and the run collects them without overwriting", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "swarm-norepo-"));
		const c = controller(cwd, {}, [], undefined, undefined, { finishGraceMs: 300, plan: folderPlan() });
		const from = stub.requests.length;
		try {
			await c.start();
			await until(() => c.snapshot().members.every((m) => m.state !== "working" && m.state !== "tool"), 30_000, "park");
			expect(c.board.entries.find((e) => e.text.startsWith("started"))?.text).toContain(
				"no git repo: members work in their own subfolders",
			);
			const folder = (id: string) => join(c.runDir, "folders", id);
			expect(existsSync(folder("worker-1")) && existsSync(folder("verifier"))).toBe(true);
			const prompt = stub.requests.slice(from).find((r) => r.member === "worker-1")!.system;
			expect(prompt).toContain(`your own folder at ${folder("worker-1")}`);
			expect(prompt).not.toMatch(/git push|git rebase/);
			// The coordinator's wake has the folder rule: no branch, no commit.
			const wake = c.coordinatorWake();
			expect(wake).toContain("Call swarm_finish when @verifier has signed off on the workers' files as they are now.");
			expect(wake).toContain(
				"If a post above is @verifier's sign-off after the workers' last changes, call swarm_finish now.",
			);
			expect(wake).not.toMatch(/commit|swarm\//);
			// A handoff with nothing in the folder is not done.
			const empty = (await c.finish("Done")) as FinishRefusal;
			expect(empty.refused).toContain("@worker-1's folder is empty.");
			mkdirSync(join(folder("worker-1"), "notes"), { recursive: true });
			writeFileSync(join(folder("worker-1"), "reader.py"), "x = 1\n");
			writeFileSync(join(folder("worker-1"), "notes", "a.txt"), "a\n");
			c.board.postSync("worker-1", { text: "reader.py saved, @verifier please check", kind: "result" });
			// A post that is not a sign-off (no kind result) does not count.
			c.board.postSync("verifier", { text: "@coordinator checking reader.py now" });
			expect(((await c.finish("Done")) as FinishRefusal).refused).toContain("@verifier has not signed off");
			// A sign-off without the workers' files in the verifier's folder covers nothing.
			c.board.postSync("verifier", { text: "reader.py checked. @coordinator signed off.", kind: "result" });
			expect(((await c.finish("Done")) as FinishRefusal).refused).toContain(
				"@verifier did not check the workers' files as they are: notes/a.txt (@worker-1's), reader.py (@worker-1's) are not in its folder.",
			);
			cpSync(folder("worker-1"), folder("verifier"), { recursive: true });
			c.board.postSync("verifier", { text: "reader.py checked. @coordinator signed off.", kind: "result" });
			// An edit after the sign-off undoes it.
			writeFileSync(join(folder("worker-1"), "reader.py"), "x = 2\n");
			expect(((await c.finish("Done")) as FinishRefusal).refused).toContain("changed after @verifier's sign-off");
			writeFileSync(join(folder("worker-1"), "reader.py"), "x = 1\n");
			// A file already in the output folder stays as it is.
			const out = join(cwd, "swarm-output", c.runId, "worker-1");
			mkdirSync(out, { recursive: true });
			writeFileSync(join(out, "reader.py"), "mine\n");
			const r = (await c.finish("Done")) as RunResults;
			expect(r.outcome).toBe("done");
			expect(r.output).toEqual({
				dir: join(cwd, "swarm-output", c.runId),
				copied: [join("worker-1", "notes", "a.txt"), join("verifier", "notes", "a.txt"), join("verifier", "reader.py")],
				skipped: [join("worker-1", "reader.py")],
			});
			expect(readFileSync(join(out, "reader.py"), "utf8")).toBe("mine\n");
			expect(readFileSync(join(out, "notes", "a.txt"), "utf8")).toBe("a\n");
			expect(c.board.entries.at(-1)?.text).toMatch(
				/3 files collected in .*kept the existing worker-1\/reader.py \(not overwritten\)/,
			);
		} finally {
			await c.stop();
		}
	}, 90_000);

	describe("without git, a sign-off covers the files the run delivers", () => {
		/** Two workers and a verifier, each in a folder of its own. */
		const folderTeam = (): SwarmPlan => {
			const p = folderPlan();
			const worker2 = {
				id: "worker-2",
				role: "worker" as const,
				workspace: { kind: "folder" as const },
				brief: "Tests",
			};
			return { ...p, members: [...p.members.slice(0, 2), worker2, ...p.members.slice(2)] };
		};
		const idle = (r: Parameters<Script>[0]) => (r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" });
		const everyoneParked = (c: SwarmController) => ["worker-1", "worker-2", "verifier"].every((id) => parked(c, id));

		it("a worker that hands off to another worker, as its brief says, does not hold up the finish", async () => {
			// nogit trial 1: worker-1's brief said "then @mention @worker-2", so it never posted to the
			// verifier, and the finish was refused for want of its handoff although the verifier had signed
			// off on exactly the files the run delivered.
			const cwd = mkdtempSync(join(tmpdir(), "swarm-norepo-"));
			const c = controller(cwd, {}, [], undefined, undefined, { finishGraceMs: 5000, plan: folderTeam() });
			hook = (r) => {
				const seen = JSON.stringify(r.messages);
				// Each does its next step by what it has done so far, not by step number: swarm_wait can hand a
				// member new posts mid-turn, and the turn then goes on from there.
				const did = (marker: string) => seen.includes(marker);
				if (r.member === "worker-1" && r.step > 0 && !did("W1-DONE"))
					return did("> count.py")
						? { tool: "post_message", args: { text: "W1-DONE count.py is in my folder, @worker-2" } }
						: { tool: "bash", args: { command: "printf 'def count(t):\\n    return len(t)\\n' > count.py" } };
				if (r.member === "worker-2" && r.step > 0 && did("W1-DONE") && !did("W2-DONE"))
					return did("> test_count.py")
						? { tool: "post_message", args: { text: "W2-DONE test_count.py saved, @verifier" } }
						: { tool: "bash", args: { command: "printf 'import count\\n' > test_count.py" } };
				if (r.member === "verifier" && r.step > 0 && did("W2-DONE") && !did("V-SIGNED")) {
					// Copy first, then check in a command of its own: a check credits only files already there.
					if (!did("cp -r ../worker-1"))
						return { tool: "bash", args: { command: "cp -r ../worker-1/. . && cp -r ../worker-2/. ." } };
					if (!did("import count; print"))
						return { tool: "bash", args: { command: "python3 -c 'import count; print(1)'" } };
					return {
						tool: "post_message",
						args: { text: "V-SIGNED count.py and test_count.py pass. @coordinator signed off.", kind: "result" },
					};
				}
				return r.member === "coordinator" ? undefined : idle(r);
			};
			try {
				await c.start();
				await until(
					() => c.board.entries.some((e) => e.text.startsWith("V-SIGNED")) && everyoneParked(c),
					60_000,
					"the verifier's sign-off",
				);
				// worker-1 posted only to worker-2.
				expect(c.board.entries.filter((e) => e.from === "worker-1").map((e) => e.to)).toEqual([["worker-2"]]);
				const r = await c.finish("Done");
				expect((r as FinishRefusal).refused).toBeUndefined();
				expect((r as RunResults).outcome).toBe("done");
			} finally {
				hook = undefined;
				await c.stop();
			}
		}, 120_000);

		it("counts only for the workers' files as they are, tested by the verifier's last command", async () => {
			// nogit trial 2: worker-2 saved a stub count.py next to its tests; the verifier copied that,
			// "fixed" it and signed off, while worker-1's real count.py failed the tests.
			const cwd = mkdtempSync(join(tmpdir(), "swarm-norepo-"));
			const c = controller(cwd, {}, [], undefined, undefined, { finishGraceMs: 300, plan: folderTeam() });
			const folder = (id: string) => join(c.runDir, "folders", id);
			const from = stub.requests.length;
			let job: Call[] = [];
			let jobs = 0;
			hook = (r) => {
				if (r.member === "verifier" && r.turn > 0)
					return r.step === 0 ? { tool: "read_board" } : (job[r.step - 1] ?? { tool: "swarm_wait" });
				return r.member === "coordinator" ? undefined : idle(r);
			};
			const sign: Call = { tool: "post_message", args: { text: "Checked. @coordinator signed off.", kind: "result" } };
			/** Wake the verifier to run `calls`, then wait until it parks; returns its sign-off's result. */
			const verify = async (calls: Call[]) => {
				job = [...calls, sign];
				jobs++;
				const turn = jobs;
				c.board.postSync("worker-2", { text: "please check", to: ["verifier"] });
				await until(
					() =>
						stub.requests
							.slice(from)
							.some((r) => r.member === "verifier" && r.turn === turn && r.step === job.length + 1),
					30_000,
					"sign-off",
				);
				await until(() => parked(c, "verifier"), 30_000, "verifier parked");
				const req = stub.requests
					.slice(from)
					.find((r) => r.member === "verifier" && r.turn === turn && r.step === job.length + 1);
				return JSON.stringify(req?.messages.at(-1));
			};
			const refusal = async () => ((await c.finish("Done")) as FinishRefusal).refused;
			try {
				await c.start();
				await until(() => everyoneParked(c), 30_000, "park");
				writeFileSync(join(folder("worker-1"), "count.py"), "real\n");
				writeFileSync(join(folder("worker-2"), "test_count.py"), "tests\n");
				writeFileSync(join(folder("worker-2"), "count.py"), "stub\n");
				// Caches written by running the code are not the workers' files.
				mkdirSync(join(folder("worker-1"), "__pycache__"));
				writeFileSync(join(folder("worker-1"), "__pycache__", "count.cpython-312.pyc"), "x");
				const stale = await verify([
					{ tool: "bash", args: { command: "cp -r ../worker-2/. . && echo fixed >> count.py" } },
				]);
				expect(stale).toContain(
					"This sign-off does not count: @worker-1 and @worker-2 have different versions of count.py, so the run would deliver more than one.",
				);
				expect(await refusal()).toContain("@worker-1 and @worker-2 have different versions of count.py");
				// worker-2 deletes its stub: the sign-off was for other files.
				rmSync(join(folder("worker-2"), "count.py"));
				expect(await refusal()).toContain("Files in the workers' folders changed after @verifier's sign-off");
				// A sign-off on its "fixed" copy is not one on worker-1's file.
				c.board.postSync("verifier", { text: "Checked again. @coordinator signed off.", kind: "result" });
				expect(await refusal()).toContain(
					"@verifier did not check the workers' files as they are: count.py (@worker-1's) is not the same in its folder.",
				);
				// Review of #26: it runs the checks, then copies the workers' files in, in one command. They were
				// not there when the checks ran, so the sign-off does not count, though its folder now matches.
				const copiedAfter = await verify([
					{
						tool: "bash",
						args: { command: "rm -f count.py; cat count.py; cp -r ../worker-1/. . && cp -r ../worker-2/. ." },
					},
				]);
				expect(copiedAfter).toContain(
					"This sign-off does not count: the workers' files were not all in your folder, unchanged, both before your last command started and after it ended",
				);
				expect(await refusal()).toContain(
					"were not all in its folder, unchanged, both before its last command started",
				);
				// Its last command ran on the workers' files as they are: the sign-off counts, and notes it writes
				// afterwards in its own folder do not change that.
				const ok = await verify([
					{ tool: "bash", args: { command: "cat count.py test_count.py" } },
					{ tool: "write", args: { path: "notes.txt", content: "all good\n" } },
				]);
				expect(ok).not.toContain("does not count");
				expect(await c.finishCheck(0)).toEqual([]);
				// Making a file executable changes it: a script that runs or not is not the same file.
				chmodSync(join(folder("worker-1"), "count.py"), 0o755);
				expect(await refusal()).toContain("Files in the workers' folders changed after @verifier's sign-off");
				// A copy over its own keeps its own mode (0644): not worker-1's file.
				const mode = await verify([{ tool: "bash", args: { command: "cp ../worker-1/count.py . && cat count.py" } }]);
				expect(mode).toContain("count.py (@worker-1's) is not the same in its folder");
				const exec = await verify([
					{ tool: "bash", args: { command: "chmod +x count.py" } },
					{ tool: "bash", args: { command: "./count.py; cat test_count.py" } },
				]);
				expect(exec).not.toContain("does not count");
				expect(await c.finishCheck(0)).toEqual([]);
				// Taking only the owner's execute bit away (0655: the owner gets EACCES) changes the file too.
				chmodSync(join(folder("worker-1"), "count.py"), 0o655);
				expect((await c.finishCheck(0)).join("\n")).toContain(
					"Files in the workers' folders changed after @verifier's sign-off",
				);
				chmodSync(join(folder("worker-1"), "count.py"), 0o755);
				// Running the code again writes caches in the workers' folders: that changes nothing.
				writeFileSync(join(folder("worker-1"), "__pycache__", "count.cpython-312.pyc"), "y");
				expect(((await c.finish("Done")) as RunResults).outcome).toBe("done");
			} finally {
				hook = undefined;
				await c.stop();
			}
		}, 120_000);

		describe("a run where everyone stopped after a refused swarm_finish", () => {
			const results = (c: SwarmController) => JSON.parse(readFileSync(join(c.board.dir, "results.json"), "utf8"));
			/** nogit trials 1 and 4: the finish was refused, then every member was parked. */
			async function stuckRun(
				verifierOnWake: (r: Parameters<Script>[0]) => ReturnType<Script> | undefined,
				policy: Partial<SwarmPolicy> = {},
				clock?: () => number,
			) {
				const cwd = mkdtempSync(join(tmpdir(), "swarm-norepo-"));
				const notices: string[] = [];
				const mentions: BoardEntry[] = [];
				const c = controller(cwd, policy, mentions, undefined, undefined, {
					finishGraceMs: 300,
					plan: folderTeam(),
					onNotice: (m) => notices.push(m),
					...(clock ? { clock } : {}),
				});
				hook = (r) => {
					if (r.member === "verifier" && JSON.stringify(r.messages).includes("the run is stuck until you act")) {
						const h = verifierOnWake(r);
						if (h) return h;
					}
					return r.member === "coordinator" ? undefined : idle(r);
				};
				await c.start();
				await until(() => everyoneParked(c), 30_000, "park");
				const folder = (id: string) => join(c.runDir, "folders", id);
				writeFileSync(join(folder("worker-1"), "count.py"), "real\n");
				writeFileSync(join(folder("worker-2"), "test_count.py"), "tests\n");
				// The verifier signs off on copies it never made.
				c.board.postSync("verifier", { text: "All pass. @coordinator signed off.", kind: "result" });
				c.setCoordinatorBusy(true);
				const first = (await c.finish("Done")) as FinishRefusal;
				expect(first.refused).toContain("@verifier did not check the workers' files as they are");
				expect(((await c.finish("Done")) as FinishRefusal).endTurn).toBe(true);
				const wakes = c.snapshot().members.find((m) => m.id === "verifier")!.wakes;
				// The coordinator's turn ends, and nothing else is pending.
				c.setCoordinatorBusy(false);
				return { c, notices, mentions, wakes };
			}
			/** Wait for `cond`, running the monitor's round (as its timer does every 30 s) meanwhile. */
			async function monitored(c: SwarmController, cond: () => boolean, what: string) {
				await until(
					() => {
						c.runMonitor();
						return cond();
					},
					30_000,
					what,
				);
			}

			it("wakes the member who can unblock it with the refusal's reason, then stops when that changes nothing", async () => {
				const { c, notices, wakes } = await stuckRun(() => undefined);
				try {
					await monitored(c, () => c.snapshot().phase === "stopped", "the run to stop");
					const wake = c.board.entries.find((e) => e.from === "system" && e.to.includes("verifier"));
					expect(wake?.text).toMatch(
						/^@verifier swarm_finish was refused, and every member has stopped, so the run is stuck until you act\. It lacked:\n- verifier's sign-off \(#\d+\) does not count: verifier did not check the workers' files as they are: count\.py \(worker-1's\), test_count\.py \(worker-2's\) are not in its folder\./,
					);
					// It wakes the verifier alone, once; the explanation at the end, which names it, wakes no one.
					expect(wake?.to).toEqual(["verifier"]);
					expect(c.snapshot().members.find((m) => m.id === "verifier")!.wakes).toBe(wakes + 1);
					expect(c.snapshot().members.find((m) => m.id === "worker-1")!.wakes).toBe(1);
					const why =
						"swarm_finish was refused, then every member stopped with nothing left to wake them, and waking @verifier with the reason changed nothing that lets it finish";
					expect(notices.at(-1)).toContain(`The swarm stopped because it cannot go on: ${why}.`);
					expect(notices.at(-1)).toContain("Still missing for a finish:\n- @verifier's sign-off");
					expect(results(c).cannotGoOn.reason).toBe(why);
					expect(results(c).outcome).toBe("stopped");
				} finally {
					hook = undefined;
					await c.stop();
				}
			}, 90_000);

			it("with keepGoing, recovers the refusal rather than nudging the coordinator to keep going", async () => {
				// Review of #26: the keep-going nudge ran first each round and kept the coordinator busy, so
				// recovery never ran. Each monitor round here is a minute later, long enough for a nudge.
				let skew = 0;
				const { c, notices } = await stuckRun(
					() => undefined,
					{ keepGoing: true },
					() => Date.now() + skew,
				);
				try {
					await monitored(
						c,
						() => {
							skew += 61_000;
							return c.snapshot().phase === "stopped";
						},
						"the run to stop",
					);
					const nudges = c.board.entries.filter(
						(e) => e.from === "system" && e.to.includes("coordinator") && e.text.startsWith("There is still time left"),
					);
					expect(nudges).toEqual([]);
					expect(c.board.entries.some((e) => e.from === "system" && e.to.includes("verifier"))).toBe(true);
					expect(notices.at(-1)).toContain("waking @verifier with the reason changed nothing");
				} finally {
					hook = undefined;
					await c.stop();
				}
			}, 90_000);

			it(`wakes the coordinator once members have acted, and stops after ${STUCK_WAKES} wakes`, async () => {
				// The verifier copies the files and tells a worker, but not the coordinator.
				const { c, notices, mentions } = await stuckRun((r) => {
					if (r.step === 1)
						return { tool: "bash", args: { command: "cp -r ../worker-1/. . && cp -r ../worker-2/. ." } };
					if (r.step === 2 && !JSON.stringify(r.messages).includes("copied your files"))
						return { tool: "post_message", args: { text: "@worker-1 copied your files" } };
					return undefined;
				});
				try {
					await monitored(
						c,
						() =>
							mentions.some((e) => e.from === "system" && e.text.startsWith("@coordinator every member has stopped")),
						"the coordinator's wake",
					);
					expect(mentions.find((e) => e.from === "system")?.text).toContain(
						"Members have posted or changed files since. If the verifier has now signed off on the latest work, call swarm_finish",
					);
					// Its turn ends with no finish: nothing is left to wake anyone, so the run stops.
					await monitored(c, () => c.snapshot().phase === "stopped", "the run to stop");
					expect(notices.at(-1)).toContain("waking @verifier, then @coordinator with the reason changed nothing");
				} finally {
					hook = undefined;
					await c.stop();
				}
			}, 90_000);
		});
	});

	it("a folder plan in a repository with no commits makes no branch", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "swarm-unborn-"));
		execFileSync("git", ["init", "-q"], { cwd });
		const c = controller(cwd, {}, [], undefined, undefined, { plan: folderPlan() });
		try {
			await c.start();
			expect(c.board.entries.find((e) => e.text.startsWith("started"))?.text).toContain(
				"no git repo: members work in their own subfolders",
			);
			expect(existsSync(join(c.runDir, "folders", "worker-1"))).toBe(true);
			expect(() => execFileSync("git", ["rev-parse", "--verify", "-q", c.branch], { cwd, stdio: "pipe" })).toThrow();
		} finally {
			await c.stop();
		}
	}, 90_000);

	describe("in a repository with no commits", () => {
		const git = (cwd: string, ...a: string[]) =>
			execFileSync("git", a, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
		const fresh = (files: Record<string, string> = {}) => {
			const cwd = mkdtempSync(join(tmpdir(), "swarm-unborn-"));
			git(cwd, "init", "-q");
			for (const [path, text] of Object.entries(files)) {
				mkdirSync(join(cwd, path, ".."), { recursive: true });
				writeFileSync(join(cwd, path), text);
			}
			return cwd;
		};
		const refs = (cwd: string) => git(cwd, "for-each-ref", "--format=%(refname)").split("\n").filter(Boolean);

		it("members get worktrees of the files, without ignored ones, and HEAD and the index stay as they were", async () => {
			const cwd = fresh({
				".gitignore": "secret.env\n",
				"secret.env": "x\n",
				"staged.txt": "s\n",
				"src/loose.txt": "l\n",
			});
			git(cwd, "add", "staged.txt");
			const index = readFileSync(join(cwd, ".git", "index"));
			const c = controller(cwd);
			try {
				await c.start();
				expect(c.board.entries.find((e) => e.text.startsWith("started"))?.text).toContain(
					`worktrees swarm/${c.runId}/worker-1`,
				);
				for (const m of ["worker-1", "verifier"]) {
					const wt = join(c.runDir, "worktrees", m);
					expect(readFileSync(join(wt, "staged.txt"), "utf8")).toBe("s\n");
					expect(readFileSync(join(wt, "src", "loose.txt"), "utf8")).toBe("l\n");
					expect(existsSync(join(wt, ".gitignore"))).toBe(true);
					expect(existsSync(join(wt, "secret.env"))).toBe(false);
					expect(existsSync(join(wt, ".pi"))).toBe(false);
				}
				expect(git(join(c.runDir, "worktrees", "worker-1"), "rev-parse", "HEAD")).toBe(git(cwd, "rev-parse", c.branch));
				expect(() => git(cwd, "rev-parse", "--verify", "-q", "HEAD")).toThrow();
				expect(git(cwd, "symbolic-ref", "HEAD")).toMatch(/^refs\/heads\/(main|master)$/);
				expect(readFileSync(join(cwd, ".git", "index")).equals(index)).toBe(true);
				expect(refs(cwd).every((r) => r.startsWith(`refs/heads/swarm/${c.runId}/`))).toBe(true);
				expect(refs(cwd)).toContain(`refs/heads/${c.branch}`);
			} finally {
				await c.stop();
			}
		}, 90_000);

		it("with no files, the base is an empty commit and the user's repository gets no index", async () => {
			const cwd = fresh();
			const c = controller(cwd);
			try {
				await c.start();
				expect(git(cwd, "rev-parse", `${c.branch}^{tree}`)).toBe(git(cwd, "hash-object", "-t", "tree", "/dev/null"));
				expect(existsSync(join(c.runDir, "worktrees", "worker-1"))).toBe(true);
				expect(existsSync(join(cwd, ".git", "index"))).toBe(false);
				expect(() => git(cwd, "rev-parse", "--verify", "-q", "HEAD")).toThrow();
			} finally {
				await c.stop();
			}
		}, 90_000);

		/**
		 * Run with no global or system git config, and no identity from the environment. The global
		 * config only sets user.useConfigOnly, so git never guesses an identity from the host name.
		 */
		const noIdentity = async (body: () => Promise<void>) => {
			const saved = { ...process.env };
			const global = join(mkdtempSync(join(tmpdir(), "swarm-gitconfig-")), "config");
			writeFileSync(global, "[user]\n\tuseConfigOnly = true\n");
			Object.assign(process.env, { GIT_CONFIG_GLOBAL: global, GIT_CONFIG_NOSYSTEM: "1" });
			for (const k of ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "EMAIL"])
				delete process.env[k];
			try {
				await body();
			} finally {
				process.env = saved;
			}
		};
		const idents = (cwd: string, ref: string) => git(cwd, "log", "-1", "--format=%an <%ae> / %cn <%ce>", ref);

		it("with no identity git can resolve, the base commit is by pi-swarm", async () => {
			await noIdentity(async () => {
				const cwd = fresh({ "a.txt": "a\n" });
				const c = controller(cwd);
				try {
					expect(() => git(cwd, "var", "GIT_AUTHOR_IDENT")).toThrow();
					await c.start();
					expect(idents(cwd, c.branch)).toBe("pi-swarm <pi-swarm@localhost> / pi-swarm <pi-swarm@localhost>");
					expect(existsSync(join(c.runDir, "worktrees", "worker-1", "a.txt"))).toBe(true);
					expect(() => git(cwd, "config", "user.name")).toThrow();
				} finally {
					await c.stop();
				}
			});
		}, 90_000);

		it("author and committer come from author.* and committer.* when only those are set", async () => {
			await noIdentity(async () => {
				const cwd = fresh({ "a.txt": "a\n" });
				git(cwd, "config", "author.name", "Ann");
				git(cwd, "config", "author.email", "ann@example.com");
				const c = controller(cwd);
				try {
					await c.start();
					// The committer is not configured, so only that role falls back.
					expect(idents(cwd, c.branch)).toBe("Ann <ann@example.com> / pi-swarm <pi-swarm@localhost>");
				} finally {
					await c.stop();
				}
				git(cwd, "config", "committer.name", "Cy");
				git(cwd, "config", "committer.email", "cy@example.com");
				const config = readFileSync(join(cwd, ".git", "config"));
				const d = controller(cwd);
				try {
					await d.start();
					expect(idents(cwd, d.branch)).toBe("Ann <ann@example.com> / Cy <cy@example.com>");
					expect(readFileSync(join(cwd, ".git", "config")).equals(config)).toBe(true);
				} finally {
					await d.stop();
				}
			});
		}, 90_000);

		it("a plan with a shared checkout is refused before anything is made", async () => {
			const cwd = fresh({ "a.txt": "a\n" });
			const p = plan();
			const shared = {
				...p,
				members: p.members.map((m) => (m.role === "worker" ? { ...m, workspace: { kind: "shared" as const } } : m)),
			};
			const c = controller(cwd, {}, [], undefined, undefined, { plan: shared });
			try {
				await expect(c.start()).rejects.toThrow(/A shared checkout needs a commit/);
				expect(refs(cwd)).toEqual([]);
			} finally {
				await c.stop();
			}
		}, 90_000);
	});

	describe("a run that cannot go on ends instead of looping", () => {
		// What a parked member does when woken: read the board and park again, without signing off.
		const idle = (r: Parameters<Script>[0]) => (r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" });
		const allParked = (c: SwarmController) => parked(c, "worker-1") && parked(c, "verifier");
		const results = (c: SwarmController) => JSON.parse(readFileSync(join(c.board.dir, "results.json"), "utf8"));

		it("the budget holds the verifier: the coordinator's next post ends the run and says why", async () => {
			// The real run: a commit landed with no sign-off on it, the budget then held the verifier's
			// wakes, and the coordinator, mid-turn, kept posting to it.
			const cwd = repo();
			const session = { costUsd: 0 };
			const notices: string[] = [];
			const c = controller(cwd, { budgetUsd: 1 }, [], undefined, () => ({ ...ZERO_USAGE, costUsd: session.costUsd }), {
				finishGraceMs: 300,
				onNotice: (m) => notices.push(m),
			});
			hook = (r) => (r.member === "coordinator" ? undefined : idle(r));
			try {
				await c.start();
				await until(() => allParked(c), 30_000, "members parked");
				const head = land(c, cwd, false);
				c.setCoordinatorBusy(true);
				const first = (await c.finish("Verified")) as FinishRefusal;
				expect(first.refused).toMatch(/^swarm_finish refused: the work is not done yet/);
				expect(c.snapshot().phase).toBe("running");
				// The coordinator's turn has used up the budget.
				session.costUsd = 0.999;
				const wakes = c.snapshot().members.find((m) => m.id === "verifier")!.wakes;
				c.post({ text: `@verifier please sign off on ${head.slice(0, 7)}` });
				const after = await c.afterCoordinatorPost();
				expect(after?.endTurn).toBe(true);
				const note = after!.note;
				expect(note).toContain("The swarm stopped because it cannot go on: the budget is spent ($");
				expect(note).toContain(
					`- @verifier has not signed off on the last commit of \`${c.branch}\` (${head.slice(0, 7)})`,
				);
				expect(note).toMatch(/Spent \$\d+\.\d{3} of the \$1\.00 budget \(\$\d+\.\d{3} left\)\./);
				expect(note).toContain(`the team branch \`${c.branch}\` (at ${head.slice(0, 7)})`);
				expect(note).toContain("raise budgetUsd in .pi/swarm.json and start a new run");
				expect(note).toContain("Tell the user this in plain words, then end your turn.");
				expect(c.snapshot().phase).toBe("stopped");
				expect(results(c)).toMatchObject({ outcome: "stopped" });
				expect(results(c).summary).toMatch(/^Stopped: the budget is spent/);
				// results.json keeps the whole explanation, and what was missing, for later.
				expect(results(c).cannotGoOn).toEqual({
					reason: expect.stringMatching(/^the budget is spent/),
					missing: [expect.stringContaining(`@verifier has not signed off on the last commit of \`${c.branch}\``)],
					spentUsd: expect.any(Number),
					budgetUsd: 1,
					explanation: note.split("\n\nTell the user")[0],
				});
				// The user is told directly, and the board says the same.
				expect(notices.at(-1)).toBe(note.split("\n\nTell the user")[0]);
				expect(c.board.entries.some((e) => e.from === "system" && e.text.startsWith("The swarm stopped"))).toBe(true);
				// Nobody was woken, and a further post or finish gets the same answer.
				expect(c.snapshot().members.find((m) => m.id === "verifier")!.wakes).toBe(wakes);
				expect((await c.afterCoordinatorPost())?.note).toBe(note);
			} finally {
				hook = undefined;
				await c.stop();
			}
		}, 90_000);

		it("a refused swarm_finish ends the run when no member can be woken, and so does the coordinator's turn ending", async () => {
			for (const how of ["finish", "turn end"] as const) {
				const cwd = repo();
				const session = { costUsd: 0 };
				const notices: string[] = [];
				const c = controller(
					cwd,
					{ budgetUsd: 1 },
					[],
					undefined,
					() => ({ ...ZERO_USAGE, costUsd: session.costUsd }),
					{
						finishGraceMs: 300,
						onNotice: (m) => notices.push(m),
					},
				);
				hook = (r) => (r.member === "coordinator" ? undefined : idle(r));
				try {
					await c.start();
					await until(() => allParked(c), 30_000, "members parked");
					land(c, cwd, false);
					c.setCoordinatorBusy(true);
					session.costUsd = 0.999;
					if (how === "finish") {
						const r = (await c.finish("Verified")) as FinishRefusal;
						expect(r.endTurn).toBe(true);
						expect(r.refused).toContain("The swarm stopped because it cannot go on: the budget is spent");
					} else {
						c.setCoordinatorBusy(false);
						await until(() => c.snapshot().phase === "stopped", 10_000, "stopped");
					}
					expect(notices.at(-1)).toContain("Still missing for a finish:");
				} finally {
					hook = undefined;
					await c.stop();
				}
			}
		}, 120_000);

		it("swarm_finish refused three times with nothing new from members ends the run", async () => {
			const cwd = repo();
			const c = controller(cwd, {}, [], undefined, undefined, { finishGraceMs: 300 });
			hook = (r) => (r.member === "coordinator" ? undefined : idle(r));
			try {
				await c.start();
				await until(() => allParked(c), 30_000, "members parked");
				land(c, cwd, false);
				// One refusal per coordinator turn, as when keep-going nudges wake it. Each turn begins before
				// the last one is reported over, so the run is never idle and no stuck wake is sent.
				const refuse = async () => {
					c.setCoordinatorBusy(true);
					return (await c.finish("Verified")) as FinishRefusal;
				};
				expect((await refuse()).endTurn).toBeUndefined();
				expect((await refuse()).endTurn).toBeUndefined();
				// A member's post is progress: the count starts again.
				c.board.postSync("verifier", { text: "@coordinator still checking" });
				expect((await refuse()).endTurn).toBeUndefined();
				expect((await refuse()).endTurn).toBeUndefined();
				expect(c.snapshot().phase).toBe("running");
				const last = await refuse();
				expect(last.endTurn).toBe(true);
				expect(last.refused).toContain(
					"The swarm stopped because it cannot go on: swarm_finish was refused 3 times in a row, and no member posted or landed anything in between.",
				);
				expect(last.refused).toContain("check the work yourself (run its tests and the program) before you merge it");
				expect(last.refused).not.toContain("budget");
				expect(c.snapshot().phase).toBe("stopped");
			} finally {
				hook = undefined;
				await c.stop();
			}
		}, 90_000);

		it(`the coordinator's ${COORDINATOR_POSTS_PER_TURN}th post in a turn with no reply ends its turn`, async () => {
			const cwd = repo();
			const c = controller(cwd, { maxActiveTurns: 1 });
			hook = (r) => (r.member === "coordinator" ? undefined : idle(r));
			try {
				await c.start();
				await until(() => allParked(c), 30_000, "members parked");
				c.setCoordinatorBusy(true);
				const post = async (text: string) => {
					c.post({ text });
					return c.afterCoordinatorPost();
				};
				for (let i = 1; i < COORDINATOR_POSTS_PER_TURN; i++) expect(await post(`Waiting... ${i}`)).toBeUndefined();
				// A member's post starts the count again.
				c.board.postSync("worker-1", { text: "@coordinator on it" });
				for (let i = 1; i < COORDINATOR_POSTS_PER_TURN; i++)
					expect(await post(`@verifier sign off ${i}`)).toBeUndefined();
				const last = await post("@verifier please sign off now");
				expect(last).toEqual({
					note: `That is ${COORDINATOR_POSTS_PER_TURN} posts in this turn with no reply from a member: members read them only once your turn ends, and their replies wake you then. Your turn ends here.`,
					endTurn: true,
				});
				// The run goes on; a new turn starts a new count.
				expect(c.snapshot().phase).toBe("running");
				c.setCoordinatorBusy(false);
				c.setCoordinatorBusy(true);
				expect(await post("one more")).toBeUndefined();
				// Posts the board refused count too, and the note says so.
				for (let i = 2; i < COORDINATOR_POSTS_PER_TURN; i++)
					expect(await c.afterCoordinatorPost("Post not sent: wait 3s")).toBeUndefined();
				expect((await c.afterCoordinatorPost("Post not sent: wait 3s"))?.note).toContain(
					`That is ${COORDINATOR_POSTS_PER_TURN} posts in this turn (${COORDINATOR_POSTS_PER_TURN - 1} of them refused by the board)`,
				);
			} finally {
				hook = undefined;
				await c.stop();
			}
		}, 90_000);
	});

	it("posts for the coordinator that arrive in the turn that finishes the run are never delivered", async () => {
		const cwd = repo();
		const mentions: BoardEntry[] = [];
		// The coordinator's admitted turn stays open: it is the turn that calls swarm_finish.
		const c = controller(cwd, {}, mentions, () => {}, undefined, { finishGraceMs: 300 });
		try {
			await c.start();
			await until(
				() =>
					c
						.snapshot()
						.members.filter((m) => m.id !== "coordinator")
						.every((m) => m.state !== "working" && m.state !== "tool"),
				30_000,
				"park",
			);
			land(c, cwd);
			const n = mentions.length;
			c.setCoordinatorBusy(true);
			c.board.postSync("worker-1", { text: "@coordinator one more thing" });
			expect(((await c.finish("Verified")) as RunResults).outcome).toBe("done");
			c.setCoordinatorBusy(false);
			await sleep(300);
			expect(mentions.slice(n).map((e) => e.text)).toEqual([]);
		} finally {
			await c.stop();
		}
	}, 90_000);

	it("a stop while swarm_finish waits for turns to settle wins, and the finish posts nothing", async () => {
		const cwd = repo();
		const c = controller(cwd, {}, [], undefined, undefined, { finishGraceMs: 5_000 });
		hook = (r) => {
			if (r.member !== "worker-1") return undefined;
			if (r.step === 0) return { tool: "bash", args: { command: "sleep 3" } };
			return { tool: "swarm_wait" };
		};
		try {
			await c.start();
			await until(() => c.snapshot().members.find((m) => m.id === "worker-1")!.state === "tool", 30_000, "bash");
			const finishing = c.finish("All done");
			await sleep(300);
			const stopped = await c.stop("user stop");
			const r = (await finishing) as FinishRefusal;
			expect(stopped.outcome).toBe("stopped");
			expect(r.refused).toMatch(/The run ended while swarm_finish was checking it/);
			expect(c.board.entries.some((e) => e.from === "coordinator" && e.kind === "result")).toBe(false);
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 90_000);
});
