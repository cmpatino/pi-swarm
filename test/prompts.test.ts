import { execFileSync } from "node:child_process";
import { linkSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LocalBoard } from "../src/board/store.ts";
import { finishNow, memberPrompt, promptVars } from "../src/controller/controller.ts";
import { outsideWorkspace, postedText, toolText } from "../src/member.ts";
import { buildPlan, type PlanInput, planningPrompt, relativeBriefs } from "../src/plan.ts";
import { loadPrompts, NO_GIT, parseSwarmMd, render, SECTIONS, section, TOOLS, withoutGit } from "../src/prompts.ts";
import type { HostedModel } from "../src/types.ts";

const MODEL: HostedModel = {
	provider: "huggingface",
	model: "Qwen/Qwen3.8-27B",
	pin: "wafer",
	route: "HF router",
	contextWindow: 262144,
	maxOutputTokens: 32768,
	price: { input: 0.06, output: 1.96 },
};
const plan = buildPlan(
	{
		id: "mini",
		goal: "Rebuild wc and head",
		members: [
			{ id: "worker-1", role: "worker", brief: "Own wc" },
			{ id: "worker-2", role: "worker", brief: "Own head" },
			{ id: "verifier", role: "verifier", brief: "Check both" },
		],
	},
	MODEL,
);
const dir = () => mkdtempSync(join(tmpdir(), "swarm-md-"));

describe("SWARM.md", () => {
	it("bundles every section and tool text, with known placeholders only", () => {
		const p = loadPrompts(dir(), {});
		expect(Object.keys(p.sections).sort()).toEqual([...SECTIONS, ...SECTIONS.map((s) => `${s}${NO_GIT}`)].sort());
		expect(Object.keys(p.tools).sort()).toEqual([...TOOLS].sort());
		expect(p.sources).toHaveLength(1);
		expect(p.hash).toMatch(/^[0-9a-f]{8}$/);
	});

	it("composes a member's prompt from team, board and role sections", () => {
		const p = loadPrompts(dir(), {});
		const w = plan.members.find((m) => m.id === "worker-1")!;
		const text = memberPrompt(plan, w, "/tmp/wt", p, "swarm/run/main");
		expect(text).toContain("You are @worker-1, the worker in a team of 4");
		expect(text).toContain("@coordinator (coordinator), @worker-2 (worker), @verifier (verifier)");
		expect(text).toContain("git push . HEAD:swarm/run/main");
		expect(text).toContain("Your brief: Own wc");
		expect(text).toContain("claim your piece");
		expect(text).not.toContain("{{");
		const v = memberPrompt(plan, plan.members.find((m) => m.id === "verifier")!, "/tmp/s", p, "b");
		expect(v).toContain("You never change the program");
		expect(v).toContain("without file-editing tools");
		// A Qwen3.5-9B verifier re-implemented the code and tests inline and passed a CLI that read
		// its filename instead of the file: it runs the committed tests and the real program.
		expect(v).toContain("run the committed tests as they are, with the project's own test command.");
		// A verifier ran `cd test && python3 -m unittest …` while the goal's command, run from the top,
		// found no tests: the goal's own check command is run as written, from the top.
		expect(v).toContain(
			"If the goal or your brief gives a command to check the work, run that command exactly as written, from the top of your checkout (your workspace), never from a subfolder",
		);
		expect(v).toMatch(/Never rewrite them, or the code they test, in a script of your own/);
		expect(v).toMatch(/Check each requirement in the goal on the real program.*run the tool on it/);
		expect(v).toMatch(/If anything fails, do not sign off/);
		const nv = memberPrompt(plan, plan.members.find((m) => m.id === "verifier")!, "/tmp/s", p, "b", true);
		expect(nv).toContain("run their tests as they are");
		expect(nv).toContain(
			"run that command exactly as written, from the top of your own folder, never from a subfolder",
		);
		// Without git it tests copies of every worker's whole folder, so its sign-off can cover them.
		expect(nv).toContain("copy every worker's whole folder into your own, unchanged, so each file keeps its path");
		expect(nv).toContain("If two workers have different files at the same path, do not sign off");
		expect(nv).toMatch(/If anything fails, do not sign off/);
	});

	it("lets a project override sections and tools; an empty section switches it off", () => {
		const cwd = dir();
		mkdirSync(join(cwd, ".pi"));
		writeFileSync(
			join(cwd, ".pi", "SWARM.md"),
			"# mine\n\n## wake\n\nWoken, @{{id}}.\n\n## keep-going\n\n## tool: swarm_wait\n\nSleep until mentioned.\n\n### guidelines\n\n- Only when done.\n",
		);
		const p = loadPrompts(cwd, {});
		expect(p.sources).toHaveLength(2);
		const vars = promptVars(plan, plan.members[1]!, "/x", "b");
		expect(section(p, "wake", vars)).toBe("Woken, @worker-1.");
		expect(section(p, "keep-going", vars)).toBeUndefined();
		expect(section(p, "team", vars)).toContain("good engineering team");
		expect(p.tools.swarm_wait).toMatchObject({
			description: "Sleep until mentioned.",
			guidelines: ["Only when done."],
		});
		// The snippet the project left out stays the bundled one.
		expect(p.tools.swarm_wait?.snippet).toBe("Park until you are mentioned on the swarm board");
	});

	it("finds the repository root's SWARM.md and .pi/SWARM.md from a subdirectory", () => {
		const root = dir();
		execFileSync("git", ["init", "-q", root]);
		mkdirSync(join(root, "src", "deep"), { recursive: true });
		writeFileSync(join(root, "SWARM.md"), "## wake\n\nroot file\n");
		expect(loadPrompts(join(root, "src", "deep"), {}).sections.wake).toBe("root file");
		mkdirSync(join(root, ".pi"));
		writeFileSync(join(root, ".pi", "SWARM.md"), "## wake\n\nroot .pi file\n");
		expect(loadPrompts(join(root, "src"), {}).sections.wake).toBe("root .pi file");
		// A file in the subdirectory is not the project's.
		writeFileSync(join(root, "src", "SWARM.md"), "## wake\n\nsubdir\n");
		expect(loadPrompts(join(root, "src"), {}).sections.wake).toBe("root .pi file");
		// $PI_SWARM_MD still wins.
		const v = join(dir(), "V.md");
		writeFileSync(v, "## wake\n\nvariant\n");
		expect(loadPrompts(join(root, "src"), { PI_SWARM_MD: v }).sections.wake).toBe("variant");
	});

	it("prefers $PI_SWARM_MD over the project's files, for A/B runs", () => {
		const cwd = dir();
		writeFileSync(join(cwd, "SWARM.md"), "## wake\n\nproject\n");
		const variant = join(dir(), "B.md");
		writeFileSync(variant, "## wake\n\nvariant B\n");
		expect(loadPrompts(cwd, {}).sections.wake).toBe("project");
		const b = loadPrompts(cwd, { PI_SWARM_MD: variant });
		expect(b.sections.wake).toBe("variant B");
		expect(b.hash).not.toBe(loadPrompts(cwd, {}).hash);
	});

	it("rejects unknown sections, tools and placeholders with the file name", () => {
		expect(() => parseSwarmMd("## planning\n\nx", "A.md")).toThrow(/A.md: unknown section "## planning"/);
		expect(() => parseSwarmMd("## tool: edit\n\nx", "A.md")).toThrow(/unknown tool section/);
		expect(() => parseSwarmMd("## wake\n\nHi {{name}}", "A.md")).toThrow(
			/A.md ## wake: unknown placeholder \{\{name\}\}/,
		);
		expect(() => render("{{minutes}} left", {})).toThrow(/no value for \{\{minutes\}\}/);
	});

	it("tool text falls back to the built-in description", () => {
		const base = { description: "built in", snippet: "s", guidelines: ["g"] };
		expect(toolText({}, "read_board", base)).toEqual(base);
		expect(toolText({ read_board: { description: "mine" } }, "read_board", base)).toEqual({
			...base,
			description: "mine",
		});
	});
});

describe("board rules", () => {
	const roster = ["coordinator", "worker-1", "worker-2", "verifier", "monitor"];

	it("enforces length, gap and post count with errors the member can act on", () => {
		let now = 1_000_000;
		const b = new LocalBoard(dir(), roster, () => now, { maxLen: 20, minPostGapS: 5, maxPosts: 2, wake: ["mention"] });
		expect(() => b.checkRules("worker-1", "x".repeat(21))).toThrow(
			"Post not sent: it is 21 characters and the board allows 20. Shorten it and post again.",
		);
		b.checkRules("worker-1", "claim wc");
		b.postSync("worker-1", { text: "claim wc" });
		now += 2000;
		expect(() => b.checkRules("worker-1", "again")).toThrow(
			"Post not sent: wait 3s; the board allows one post every 5s per member.",
		);
		b.checkRules("worker-2", "others are free");
		now += 3000;
		b.postSync("worker-1", { text: "landed abc123" });
		now += 10_000;
		expect(() => b.checkRules("worker-1", "third")).toThrow("you have used all 2 of your posts");
		// Briefs from the coordinator do not count toward its limit.
		b.postSync("coordinator", { text: "brief", kind: "brief", to: ["worker-1"] });
		b.checkRules("coordinator", "fine");
	});

	it("wakes mentions only by default; thread and channel reach further", () => {
		const mk = (wake: ("mention" | "thread" | "channel")[]) => new LocalBoard(dir(), roster, Date.now, { wake });
		const m = mk(["mention"]);
		const root = m.postSync("worker-1", { text: "claiming wc, @verifier" });
		m.postSync("worker-2", { text: "I'll take head" });
		const reply = m.postSync("worker-2", { text: "wc counts bytes wrong", ref: root.seq });
		expect(reply.wake).toBeUndefined();
		expect(m.unreadFor("worker-1")).toEqual([]);

		const t = mk(["mention", "thread"]);
		const r1 = t.postSync("worker-1", { text: "claiming wc, @verifier" });
		const r2 = t.postSync("worker-2", { text: "wc counts bytes wrong", ref: r1.seq });
		expect(r2.wake?.sort()).toEqual(["worker-1"]);
		const r3 = t.postSync("verifier", { text: "confirmed", ref: r1.seq });
		expect(r3.wake?.sort()).toEqual(["worker-1", "worker-2"]);
		expect(t.unreadFor("worker-1")).toEqual([r2.seq, r3.seq]);

		// A reply to a reply still wakes the whole thread, including a branch it is not on.
		const n = mk(["mention", "thread"]);
		const root2 = n.postSync("worker-1", { text: "root" });
		n.postSync("verifier", { text: "branch A", ref: root2.seq });
		const b = n.postSync("worker-2", { text: "branch B", ref: root2.seq });
		const nested = n.postSync("coordinator", { text: "reply to B", ref: b.seq });
		expect(nested.wake?.sort()).toEqual(["verifier", "worker-1", "worker-2"]);
		expect(n.threadRoot(nested.seq)).toBe(root2.seq);
		n.postSync("verifier", { text: "unrelated" });
		const deep = n.postSync("worker-1", { text: "reply to the nested reply", ref: nested.seq });
		expect(deep.wake?.sort()).toEqual(["coordinator", "verifier", "worker-2"]);

		const c = mk(["channel"]);
		const all = c.postSync("worker-1", { text: "landed wc at abc123" });
		expect(all.to).toEqual([]);
		expect(all.wake?.sort()).toEqual(["coordinator", "verifier", "worker-2"]);
	});
});

describe("repo-relative paths", () => {
	const model = {
		provider: "p",
		model: "m",
		route: "p",
		contextWindow: 0,
		maxOutputTokens: 0,
		price: { input: 0, output: 0 },
	};
	const input = (brief: string) => ({
		id: "t",
		goal: "g",
		members: [
			{ id: "worker-1", role: "worker" as const, brief },
			{ id: "verifier", role: "verifier" as const, brief: "Check src/app.py" },
		],
	});

	it("rewrites absolute paths into the repository, and leaves others alone", () => {
		const { plan, changed } = relativeBriefs(
			buildPlan(
				input("Edit /work/app/src/app.py and /work/app/README.md; files in /work/app; see /work/app-docs/x"),
				model,
			),
			"/work/app/",
		);
		expect(changed).toEqual(["worker-1"]);
		expect(plan.members.find((m) => m.id === "worker-1")!.brief).toBe(
			"Edit src/app.py and README.md; files in the repository root; see /work/app-docs/x",
		);
		const same = buildPlan(input("Edit src/app.py"), model);
		expect(relativeBriefs(same, "/work/app")).toEqual({ plan: same, changed: [] });
	});

	it("tells the planner and the coordinator to name files repo-relative", () => {
		expect(planningPrompt("g")).toMatch(/relative to the repository root.*never by absolute path/);
		expect(planningPrompt("g")).toMatch(
			/one verifier\nthat runs the committed tests and checks each requirement of the goal on the real program/,
		);
		expect(planningPrompt("g")).toMatch(
			/"Runs the committed tests as they are on each handed-off commit, then runs the program on a real input/,
		);
		expect(planningPrompt("g", { git: false })).toMatch(/"Runs the workers' tests as they are on each handoff/);
		expect(loadPrompts(dir(), {}).sections["role: coordinator"]).toMatch(/relative to the repository root/);
	});

	it("a member writes only inside its workspace and its scratch folder, by Pi's path rules and real paths", () => {
		const base = realpathSync(mkdtempSync(join(tmpdir(), "swarm-guard-")));
		const ws = join(base, "wt");
		const scratch = join(base, "scratch");
		const checkout = join(base, "checkout");
		for (const d of [ws, scratch, checkout]) mkdirSync(d);
		expect(outsideWorkspace("src/a.py", ws, scratch)).toBeUndefined();
		expect(outsideWorkspace(join(ws, "src", "a.py"), ws, scratch)).toBeUndefined();
		expect(outsideWorkspace(join(scratch, "t.txt"), ws, scratch)).toBeUndefined();
		expect(outsideWorkspace(join(checkout, "hello.txt"), ws, scratch)).toMatch(/outside your workspace/);
		expect(outsideWorkspace("../checkout/x", ws, scratch)).toMatch(/outside your workspace/);
		expect(outsideWorkspace(`${ws}0/a`, ws, scratch)).toMatch(/outside your workspace/);
		// The temp directory at large is not the member's: only its own scratch folder is.
		expect(outsideWorkspace(join(tmpdir(), "other.txt"), ws, scratch)).toMatch(/outside your workspace/);
		// Pi's tools drop a leading @, expand ~ and read file:// URLs.
		expect(outsideWorkspace(`@${join(checkout, "x")}`, ws, scratch)).toMatch(/outside your workspace/);
		expect(outsideWorkspace("@src/a.py", ws, scratch)).toBeUndefined();
		expect(outsideWorkspace(`file://${join(checkout, "x")}`, ws, scratch)).toMatch(/outside your workspace/);
		expect(outsideWorkspace("~/x", ws, scratch)).toMatch(/outside your workspace/);
		// A symbolic link inside the workspace cannot point a write elsewhere.
		symlinkSync(checkout, join(ws, "link"));
		expect(outsideWorkspace("link/hello.txt", ws, scratch)).toMatch(/outside your workspace/);
		symlinkSync(join(checkout, "missing", "f"), join(ws, "dangling"));
		expect(outsideWorkspace("dangling", ws, scratch)).toMatch(/broken symbolic link/);
		// A file with another hard link outside would change there too.
		writeFileSync(join(checkout, "orig.txt"), "user's\n");
		linkSync(join(checkout, "orig.txt"), join(ws, "alias.txt"));
		expect(outsideWorkspace("alias.txt", ws, scratch)).toMatch(/other hard links/);
		writeFileSync(join(ws, "own.txt"), "mine\n");
		expect(outsideWorkspace("own.txt", ws, scratch)).toBeUndefined();
		// A workspace reached through a link is still the workspace.
		symlinkSync(ws, join(base, "ws-link"));
		expect(outsideWorkspace("a.py", join(base, "ws-link"), scratch)).toBeUndefined();
	});
});

describe("subfolder mode prompts", () => {
	const model = {
		provider: "p",
		model: "m",
		route: "p",
		contextWindow: 0,
		maxOutputTokens: 0,
		price: { input: 0, output: 0 },
	};
	const input = {
		id: "t",
		goal: "g",
		members: [
			{ id: "worker-1", role: "worker" as const, brief: "Write notes.md", workspace: "worktree" as const },
			{ id: "verifier", role: "verifier" as const, brief: "Check notes.md" },
		],
	};

	it("without git, every member gets a folder of its own, whatever the plan asked for", () => {
		const plan = buildPlan(input, model, { git: false });
		expect(plan.noGit).toBe(true);
		expect(plan.members.filter((m) => m.role === "worker" || m.role === "verifier").map((m) => m.workspace)).toEqual([
			{ kind: "folder" },
			{ kind: "folder" },
		]);
		expect(plan.members[0]!.brief).not.toMatch(/merge/);
		expect(buildPlan(input, model).noGit).toBeUndefined();
		expect(buildPlan(input, model).members.find((m) => m.id === "worker-1")!.workspace.kind).toBe("worktree");
	});

	it("in a repository with no commits, shared members get worktrees and read-only ones stay read-only", () => {
		const shared = {
			...input,
			members: [
				{ id: "worker-1", role: "worker" as const, brief: "Write notes.md", workspace: "shared" as const },
				{ id: "verifier", role: "verifier" as const, brief: "Check notes.md", workspace: "readonly" as const },
			],
		};
		const plan = buildPlan(shared, model, { git: true, snapshot: true });
		expect(plan.snapshot).toBe(true);
		expect(plan.noGit).toBeUndefined();
		expect(plan.members.filter((m) => m.role === "worker" || m.role === "verifier").map((m) => m.workspace)).toEqual([
			{ kind: "worktree", branch: "swarm/worker-1" },
			{ kind: "readonly" },
		]);
		expect(buildPlan(shared, model).members.find((m) => m.id === "worker-1")!.workspace.kind).toBe("shared");
		expect(buildPlan(shared, model).snapshot).toBeUndefined();
	});

	it("tells members to write in their own folder, and never to commit or push", () => {
		const plan = buildPlan(input, model, { git: false });
		const p = loadPrompts(dir(), {});
		for (const id of ["worker-1", "verifier"]) {
			const m = plan.members.find((x) => x.id === id)!;
			const text = memberPrompt(plan, m, "/proj/.pi/swarms/run/folders/" + id, p, "swarm/run/main", true);
			expect(text).toContain(`your own folder at /proj/.pi/swarms/run/folders/${id}`);
			expect(text).not.toMatch(/git (push|rebase|commit|checkout)|commit SHA|swarm\/run\/main/);
		}
		const coordinator = withoutGit(p).sections["role: coordinator"]!;
		expect(coordinator).not.toMatch(/git (push|rebase|commit|checkout|log)|\{\{branch\}\}/);
		expect(planningPrompt("g", { git: false })).toMatch(/not a git repository: each member will work in a subfolder/);
	});
});

describe("SWARM.md: starting and finishing reliably", () => {
	const both = () => {
		const p = loadPrompts(dir(), {});
		return [p, withoutGit(p)] as const;
	};

	it("the planning prompt asks for one swarm_plan call, shows its arguments and bounds the look-around", () => {
		for (const git of [true, false]) {
			const text = planningPrompt("g", { git });
			expect(text).toContain("Use at most 3 read or ls calls first");
			expect(text).toContain("your reply must be one swarm_plan");
			expect(text).toContain('no swarm exists until swarm_plan returns "Started swarm"');
			// The example is a valid swarm_plan argument object.
			const example = JSON.parse(/^Example arguments: (.+)$/m.exec(text)![1]!) as PlanInput;
			expect(example.members.map((m) => m.role)).toEqual(["worker", "verifier"]);
			expect(() => buildPlan(example, MODEL, { git })).not.toThrow();
			if (!git) expect(JSON.stringify(example)).not.toMatch(/SHA|commit/);
		}
	});

	it("the coordinator waits for members' posts instead of finishing at the start", () => {
		for (const p of both())
			expect(p.sections["role: coordinator"]).toContain(
				"The members were briefed and are working now; while they work, you wait for their posts.",
			);
	});

	it("wake: coordinator states the finish rule and the next action, with and without git", () => {
		const [git, noGit] = both();
		const vars = {
			finish: "FINISH-RULE.",
			finish_now: "call swarm_finish now",
			verifier: "checker",
			branch: "swarm/run/main",
		};
		expect(section(git, "wake: coordinator", vars)).toBe(
			"FINISH-RULE. If a post above is @checker's sign-off on the latest commit of `swarm/run/main`, call swarm_finish now. If it lists failures, @mention their owner with them. Otherwise answer what is addressed to you, then end your turn.",
		);
		const folder = section(noGit, "wake: coordinator", vars)!;
		expect(folder).toMatch(
			/^FINISH-RULE\. If a post above is @checker's sign-off after the workers' last changes, call swarm_finish now\./,
		);
		expect(folder).toContain("If it lists failures, @mention their owner with them.");
		expect(folder).not.toMatch(/commit|swarm\/run\/main/);
	});

	it("{{finish_now}} says to finish on a sign-off only inside a timed run's finish window", () => {
		expect(finishNow()).toBe("call swarm_finish now");
		expect(finishNow({ leftMs: 4 * 60_000, warnMinutes: 5 })).toBe("call swarm_finish now");
		const early = finishNow({ leftMs: 12 * 60_000, warnMinutes: 5 });
		expect(early).toMatch(/^do not call swarm_finish yet: .* finish in the last 5 minutes$/);
		const p = loadPrompts(dir(), {});
		expect(section(p, "wake: coordinator", { finish: "F.", finish_now: early, verifier: "v", branch: "b" })).toContain(
			`sign-off on the latest commit of \`b\`, ${early}.`,
		);
	});

	it("workers start now, stub what they need and land a first piece early", () => {
		const [git, noGit] = both();
		for (const p of [git, noGit]) {
			expect(p.sections["role: worker"]).toContain(
				"Start on your piece now; do not wait for teammates. If you need a teammate's part, stub it and say so on the board.",
			);
			expect(p.sections.wake).toContain("claim your piece in one line, then start on it in this same turn.");
		}
		expect(git.sections["role: worker"]).toContain(
			"Land your first working piece as soon as you have one, then improve it.",
		);
		expect(noGit.sections["role: worker"]).toContain(
			"Save your first working piece as soon as you have one, then improve it.",
		);
	});

	it("a post counts only when post_message says it was posted, matching the tool's real output", async () => {
		for (const p of both())
			expect(p.sections.board).toContain(
				'A post is sent only when post_message returns "Posted #N"; if it returns "Post not sent", do what it says: fix the message, or wait and post again, or keep working without posting.',
			);
		// The strings the prompt names are the ones the board and the tool produce.
		const b = new LocalBoard(dir(), ["coordinator", "worker-1", "verifier"], Date.now, {
			maxLen: 5,
			maxPosts: 1,
			wake: ["mention"],
		});
		// The three refusals the prompt names: fix the message, wait and post again, or stop posting.
		expect(() => b.checkRules("worker-1", "far too long")).toThrow(/^Post not sent: .*Shorten it and post again\.$/);
		const e = b.postSync("worker-1", { text: "hi" });
		expect(postedText(e)).toMatch(/^Posted #\d+/);
		expect(() => b.checkRules("worker-1", "hi")).toThrow(/^Post not sent: .*Keep working without posting\.$/);
		const gap = new LocalBoard(dir(), ["coordinator", "worker-1"], () => 1_000, { minPostGapS: 10, wake: ["mention"] });
		gap.postSync("worker-1", { text: "handoff" });
		expect(() => gap.checkRules("worker-1", "sign-off")).toThrow(/^Post not sent: wait 10s; /);
	});

	it("members read the board once more before swarm_wait", () => {
		for (const p of both())
			expect(p.sections.board).toMatch(
				/Before swarm_wait, read the board once more and answer anything addressed to you\. When your work is (landed|saved) and posted, call swarm_wait/,
			);
	});
});
