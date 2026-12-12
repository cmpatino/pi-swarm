import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { fixturePlan } from "../src/fixtures/gguf-peek.ts";
import { createSwarmExtension, type LiveSwarm, type SwarmFactory } from "../src/index.ts";
import { FixtureSource } from "../src/source.ts";
import { type BoardEntry, ZERO_USAGE } from "../src/types.ts";
import { plainTheme } from "../src/ui/plain.ts";

interface Message {
	customType: string;
	content: string;
	details?: unknown;
}
type Renderer = (m: Message, o: { expanded: boolean }, t: unknown) => { render(width: number): string[] } | undefined;
interface Tool {
	name: string;
	defaultActive?: boolean;
	execute: (
		id: string,
		params: unknown,
		signal: unknown,
		onUpdate: unknown,
		ctx: unknown,
	) => Promise<{ content: { text: string }[] }>;
}

// A swarm that only replays fixtures, standing in for the controller.
function fakeFactory(
	log: string[],
	seen: {
		opts?: Parameters<SwarmFactory>[0];
		endOnItsOwn?: () => void;
		leftMs?: number;
		refusal?: { refused: string; endTurn?: boolean };
		/** SWARM.md's wake: coordinator, as the controller renders it; unset, the fake has none. */
		wake?: string;
	} = {},
): SwarmFactory {
	return (opts) => {
		seen.opts = opts;
		const f = new FixtureSource();
		// The run ending without the coordinator (its time limit or budget).
		seen.endOnItsOwn = () => f.stop();
		const posts: BoardEntry[] = [];
		const swarm: LiveSwarm = {
			runId: `${opts.plan.id}-run`,
			snapshot: () => f.snapshot()!,
			subscribe: (l) => f.subscribe(l),
			start: async () => {
				log.push(`start ${opts.plan.id}`);
				f.setScene("running", { plan: opts.plan });
			},
			stop: async () => {
				log.push("stop");
				f.stop();
				return { totals: { ...ZERO_USAGE }, outcome: "stopped" };
			},
			// A timed run (seen.leftMs) refuses to finish without a blocker, as the controller does.
			finish: async (summary, blocker) => {
				if (seen.refusal && !blocker) return seen.refusal;
				if (seen.leftMs !== undefined && !blocker) return { refused: "swarm_finish refused: keep going" };
				log.push(`finish ${summary}${blocker ? ` (blocker: ${blocker})` : ""}`);
				f.stop();
				return { totals: { ...ZERO_USAGE, costUsd: 0.01 }, outcome: "done" };
			},
			timeLeftMs: () => seen.leftMs,
			finishRule: () =>
				seen.leftMs === undefined
					? "Call swarm_finish when @verifier has signed off."
					: `This run has a time budget: about ${seen.leftMs / 60_000} minutes remain.`,
			stopMember: async (id) => `Stopped @${id}`,
			post: (d) => {
				const e = {
					seq: posts.length + 1,
					ts: 0,
					from: "coordinator",
					to: d.to ?? [],
					kind: "message",
					text: d.text,
				} as BoardEntry;
				posts.push(e);
				log.push(`post ${d.text}`);
				return e;
			},
			read: () => ({ entries: posts, last: posts.length }),
			postAsUser: (t) => swarm.post({ text: t }),
			deliver: async (id) => `Delivered to @${id}`,
			nudge: (id) => `Nudged @${id}`,
			compact: async (id) => `Compacted @${id}`,
			replace: async (id) => `Replaced @${id}`,
			recent: () => [],
			setCoordinatorBusy: (b) => {
				log.push(`busy ${b}`);
			},
			recordCoordinatorUsage: (u) => {
				log.push(`usage ${u.costUsd}`);
			},
			...(seen.wake !== undefined ? { coordinatorWake: () => seen.wake! } : {}),
		};
		return swarm;
	};
}

// Renders a sent message the way Pi would, through the extension's registered renderer.
function renderMessage(f: ReturnType<typeof fakePi>, m: Message, width = 120): string[] {
	const theme = { ...plainTheme, bg: (_c: string, s: string) => s };
	return f.renderFns.get(m.customType)?.(m, { expanded: false }, theme)?.render(width) ?? [];
}

// A recording stand-in for Pi's ExtensionAPI and context: enough to drive commands and tools.
function fakePi() {
	const log: string[] = [];
	const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
	const shortcuts = new Map<string, unknown>();
	const renderers = new Set<string>();
	const renderFns = new Map<string, Renderer>();
	const tools = new Map<string, Tool>();
	let activeTools = ["read", "bash"];
	const handlers = new Map<string, (e: unknown, ctx: unknown) => void>();
	const messages: Message[] = [];
	const userMessages: string[] = [];
	const entries: string[] = [];
	// The coordinator's session entries, as Pi's sessionManager returns them.
	const session: { type: string; usage?: unknown; message?: unknown }[] = [];
	const seen: NonNullable<Parameters<typeof fakeFactory>[1]> = {};
	const pi = {
		on: (event: string, h: (e: unknown, ctx: unknown) => void) => handlers.set(event, h),
		registerCommand: (name: string, opts: { handler: (args: string, ctx: unknown) => Promise<void> }) =>
			commands.set(name, opts),
		registerShortcut: (key: string, opts: unknown) => shortcuts.set(key, opts),
		registerTool: (t: Tool) => {
			tools.set(t.name, t);
			if (t.defaultActive !== false) activeTools.push(t.name);
		},
		getActiveTools: () => [...activeTools],
		setActiveTools: (names: string[]) => {
			activeTools = names;
		},
		registerMessageRenderer: (type: string, fn: Renderer) => {
			renderers.add(type);
			renderFns.set(type, fn);
		},
		registerEntryRenderer: (type: string) => renderers.add(type),
		sendMessage: (m: Message) => messages.push(m),
		sendUserMessage: (t: string) => userMessages.push(t),
		appendEntry: (type: string) => entries.push(type),
	};
	const widgets = new Map<string, unknown>();
	const status = new Map<string, string | undefined>();
	const notes: string[] = [];
	const selects: string[][] = [];
	let selectAnswer = (choices: string[]) => choices[0];
	// A git repository with a commit, as /swarm needs (see the tests for the cases without one).
	const cwd = mkdtempSync(join(tmpdir(), "swarm-ext-"));
	execFileSync("git", ["init", "-q"], { cwd });
	execFileSync(
		"git",
		["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "init"],
		{
			cwd,
		},
	);
	const ctx = {
		hasUI: true,
		cwd,
		sessionManager: { getEntries: () => session },
		model: {
			id: "Qwen/Qwen3.8-27B:wafer",
			provider: "huggingface",
			contextWindow: 262144,
			maxTokens: 32768,
			cost: { input: 0.06, output: 1.96 },
		},
		ui: {
			theme: plainTheme,
			setWidget: (k: string, v: unknown) => widgets.set(k, v),
			setStatus: (k: string, v: string | undefined) => status.set(k, v),
			notify: (m: string) => notes.push(m),
			select: async (_title: string, choices: string[]) => {
				selects.push(choices);
				return selectAnswer(choices);
			},
			custom: async () => undefined as unknown,
		},
	};
	const ext = createSwarmExtension(fakeFactory(log, seen));
	ext(pi as never);
	handlers.get("session_start")?.({}, ctx);
	const plan = fixturePlan("Build gguf-peek");
	const planArgs = (goal = "Build gguf-peek") => ({
		id: "gguf-peek",
		goal,
		members: plan.members
			.filter((m) => m.role === "worker" || m.role === "verifier")
			.map((m) => ({ id: m.id, role: m.role, brief: m.brief })),
	});
	return {
		pi,
		ctx,
		log,
		session,
		seen,
		commands,
		shortcuts,
		renderers,
		renderFns,
		tools,
		active: () => activeTools,
		handlers,
		messages,
		userMessages,
		entries,
		widgets,
		status,
		notes,
		selects,
		answer: (f: (c: string[]) => string | undefined) => {
			selectAnswer = f as typeof selectAnswer;
		},
		swarmPlan: (goal?: string) => tools.get("swarm_plan")!.execute("1", planArgs(goal), undefined, undefined, ctx),
		tool: (name: string, params: unknown) => tools.get(name)!.execute("1", params, undefined, undefined, ctx),
	};
}

describe("extension wiring", () => {
	it("registers /swarm, its shortcuts, renderers and inactive coordinator tools", () => {
		const f = fakePi();
		expect([...f.commands.keys()]).toEqual(["swarm"]);
		expect([...f.shortcuts.keys()].sort()).toEqual(["alt+s", "alt+t", "alt+w"]);
		expect(f.renderers).toEqual(new Set(["swarm-plan", "swarm-open", "swarm-status"]));
		expect([...f.tools.keys()].sort()).toEqual(["post_message", "read_board", "swarm_finish", "swarm_plan"]);
		expect(f.active()).toEqual(["read", "bash"]);
	});

	it("/swarm <goal> asks the session's model for a plan through swarm_plan", async () => {
		const f = fakePi();
		await f.commands.get("swarm")?.handler("Build gguf-peek", f.ctx);
		expect(f.active()).toContain("swarm_plan");
		expect(f.userMessages[0]).toContain("Build gguf-peek");
		expect(f.userMessages[0]).toContain("swarm_plan");
	});

	it("swarm_plan shows the plan, and Start launches the swarm, tray and coordinator tools", async () => {
		const f = fakePi();
		const r = await f.swarmPlan();
		expect(f.messages[0]?.customType).toBe("swarm-plan");
		expect(f.messages[0]?.content).toContain("Build gguf-peek");
		expect(f.messages[0]?.content).toContain("Qwen/Qwen3.8-27B:wafer");
		expect(f.selects[0]?.[0]).toMatch(/^Start/);
		expect(f.log).toContain("start gguf-peek");
		expect(r.content[0]?.text).toMatch(/Started swarm gguf-peek/);
		// The coordinator is told the run is not done yet, so it ends its turn instead of finishing.
		expect(r.content[0]?.text).toContain(
			"Members are starting now. Nothing has landed or been verified yet, so the run is not done. Reply in one line and end your turn",
		);
		expect(f.widgets.get("swarm-tray")).toBeTypeOf("function");
		expect(f.status.get("swarm")).toContain("gguf-peek");
		expect(f.active()).toEqual(expect.arrayContaining(["post_message", "read_board", "swarm_finish"]));
		await f.tool("post_message", { text: "@worker-2 sizes in GiB" });
		expect(f.log).toContain("post @worker-2 sizes in GiB");
		await expect(f.swarmPlan()).rejects.toThrow(/already running/);
		const done = await f.tool("swarm_finish", { summary: "merged" });
		expect(done.content[0]?.text).toContain("finished (done)");
	});

	it("a timed swarm tells the coordinator the time left, and swarm_finish needs a blocker to end it early", async () => {
		const f = fakePi();
		f.seen.leftMs = 12 * 60_000;
		const r = await f.swarmPlan();
		const started = r.content[0]?.text ?? "";
		// One finish rule, the controller's: no sign-off-only rule beside it.
		expect(started).toContain("This run has a time budget: about 12 minutes remain.");
		expect(started).not.toMatch(/swarm_finish once @verifier has signed off/);
		// Its wakes carry the clock.
		f.seen.opts!.onCoordinatorMention!(
			[{ seq: 9, ts: 0, from: "verifier", to: ["coordinator"], kind: "message", text: "@coordinator signed off" }],
			{ triggerTurn: false },
		);
		expect(f.messages.at(-1)?.content).toMatch(/^Board posts for you \(@coordinator\) · about 12 minutes remain:/);
		// Too early: refused, the swarm keeps running.
		const refused = await f.tool("swarm_finish", { summary: "all landed" });
		expect(refused.content[0]?.text).toBe("swarm_finish refused: keep going");
		expect(f.log.some((l) => l.startsWith("finish"))).toBe(false);
		// A stated blocker ends it.
		const done = await f.tool("swarm_finish", { summary: "stopped", blocker: "provider down" });
		expect(done.content[0]?.text).toContain("finished (done)");
		expect(f.log).toContain("finish stopped (blocker: provider down)");
	});

	it("an untimed swarm keeps the sign-off rule and plain wakes", async () => {
		const f = fakePi();
		const r = await f.swarmPlan();
		expect(r.content[0]?.text).toContain("Call swarm_finish when @verifier has signed off.");
		f.seen.opts!.onCoordinatorMention!(
			[{ seq: 9, ts: 0, from: "verifier", to: ["coordinator"], kind: "message", text: "@coordinator signed off" }],
			{ triggerTurn: false },
		);
		expect(f.messages.at(-1)?.content).toMatch(/^Board posts for you \(@coordinator\):/);
		// Without a wake: coordinator section from the swarm, the posts still carry the finish rule.
		expect(f.messages.at(-1)?.content).toMatch(/signed off\n\nCall swarm_finish when @verifier has signed off\.$/);
	});

	it("board posts that wake the coordinator end with SWARM.md's wake: coordinator", async () => {
		const f = fakePi();
		f.seen.wake =
			"Call swarm_finish when @verifier has signed off. If a post above is @verifier's sign-off, call swarm_finish now.";
		await f.swarmPlan();
		f.seen.opts!.onCoordinatorMention!(
			[
				{
					seq: 9,
					ts: 0,
					from: "verifier",
					to: ["coordinator"],
					kind: "result",
					text: "@coordinator signed off on abc1234",
				},
			],
			{ triggerTurn: true },
		);
		const content = f.messages.at(-1)?.content ?? "";
		expect(content).toMatch(/^Board posts for you \(@coordinator\):\n\n/);
		expect(content).toContain("signed off on abc1234");
		expect(content.endsWith(`\n\n${f.seen.wake}`)).toBe(true);
		// A project that switches the section off gets the posts alone.
		f.seen.wake = "";
		f.seen.opts!.onCoordinatorMention!(
			[{ seq: 10, ts: 0, from: "worker-1", to: ["coordinator"], kind: "message", text: "@coordinator question" }],
			{ triggerTurn: true },
		);
		expect(f.messages.at(-1)?.content).toMatch(/question$/);
	});

	it("coordinator turns are reported to the running swarm", async () => {
		const f = fakePi();
		await f.swarmPlan();
		f.handlers.get("agent_start")?.({}, f.ctx);
		f.handlers.get("agent_settled")?.({}, f.ctx);
		expect(f.log).toEqual(expect.arrayContaining(["busy true", "busy false"]));
	});

	it("the planning turn holds its slot and is charged before members start", async () => {
		const f = fakePi();
		// swarm_plan runs inside a coordinator turn that began before any swarm existed.
		f.handlers.get("agent_start")?.({}, f.ctx);
		f.handlers.get("message_end")?.(
			{ message: { role: "assistant", usage: { input: 1000, output: 100, cost: { total: 0.25 } } } },
			f.ctx,
		);
		await f.swarmPlan();
		const start = f.log.indexOf("start gguf-peek");
		expect(f.log.indexOf("busy true")).toBeGreaterThanOrEqual(0);
		expect(f.log.indexOf("busy true")).toBeLessThan(start);
		expect(f.log.indexOf("usage 0.25")).toBeLessThan(start);
	});

	it("the run's coordinator usage is its session's since the turn that started it, cache and compaction included", async () => {
		const f = fakePi();
		const msg = (usage: object) => ({ type: "message", message: { role: "assistant", usage } });
		const u = (input: number, cacheRead: number, cacheWrite: number, output: number, total: number) => ({
			input,
			cacheRead,
			cacheWrite,
			output,
			cost: { total },
		});
		// Earlier chat in the session is not the run's.
		f.session.push(msg(u(5000, 0, 0, 500, 1)));
		f.handlers.get("agent_start")?.({}, f.ctx);
		// The planning turn, which started the run, is.
		f.session.push(msg(u(100, 800, 50, 20, 0.1)));
		await f.swarmPlan();
		f.session.push(msg(u(200, 1600, 0, 40, 0.2)));
		f.session.push({ type: "compaction", usage: u(3000, 0, 0, 300, 0.3) });
		f.session.push({ type: "message", message: { role: "user" } });
		const usage = f.seen.opts!.coordinatorUsage!();
		expect(usage).toMatchObject({ input: 3300, cacheRead: 2400, cacheWrite: 50, output: 360 });
		expect(usage.costUsd).toBeCloseTo(0.6, 9);
		// Compaction is charged to the running swarm as it happens.
		f.handlers.get("session_compact")?.({ compactionEntry: { usage: u(10, 0, 0, 1, 0.05) } }, f.ctx);
		expect(f.log).toContain("usage 0.05");
	});

	it("usage from the turn that finishes the swarm still reaches it", async () => {
		const f = fakePi();
		f.handlers.get("agent_start")?.({}, f.ctx);
		await f.swarmPlan();
		await f.tool("swarm_finish", { summary: "done" });
		f.handlers.get("message_end")?.({ message: { role: "assistant", usage: { cost: { total: 0.5 } } } }, f.ctx);
		f.handlers.get("agent_settled")?.({}, f.ctx);
		expect(f.log).toContain("usage 0.5");
		// After that turn settles, later chat is not charged to the finished swarm.
		f.handlers.get("agent_start")?.({}, f.ctx);
		f.handlers.get("message_end")?.({ message: { role: "assistant", usage: { cost: { total: 0.75 } } } }, f.ctx);
		expect(f.log).not.toContain("usage 0.75");
	});

	it("a run that ends on its own while the coordinator is idle takes nothing from later chat", async () => {
		const f = fakePi();
		await f.swarmPlan();
		f.seen.endOnItsOwn!();
		f.handlers.get("agent_start")?.({}, f.ctx);
		f.handlers.get("message_end")?.({ message: { role: "assistant", usage: { cost: { total: 0.9 } } } }, f.ctx);
		f.handlers.get("session_compact")?.({ compactionEntry: { usage: { cost: { total: 0.4 } } } }, f.ctx);
		f.handlers.get("agent_settled")?.({}, f.ctx);
		expect(f.log).not.toContain("usage 0.9");
		expect(f.log).not.toContain("usage 0.4");
		expect(f.log.filter((l) => l === "busy true")).toEqual([]);
	});

	it("a second plan opens pending and expanded; the first card stays started", async () => {
		const f = fakePi();
		await f.swarmPlan("First goal");
		await f.commands.get("swarm")?.handler("stop", f.ctx);
		let secondCard: string[] = [];
		f.answer((c) => {
			// Render the new card while its confirmation is still open.
			secondCard = renderMessage(f, f.messages.at(-1)!);
			return c.at(-1);
		});
		await f.swarmPlan("Second goal");
		const plans = f.messages.filter((m) => m.customType === "swarm-plan");
		expect(plans).toHaveLength(2);
		expect(secondCard.join("\n")).toContain("Second goal");
		expect(secondCard.join("\n")).not.toContain("ctrl+o to expand");
		const first = renderMessage(f, plans[0]!).filter((l) => l.trim());
		expect(first).toHaveLength(1);
		expect(first[0]).toContain("ctrl+o to expand");
	});

	it("Cancel starts nothing and tells the coordinator", async () => {
		const f = fakePi();
		f.answer((c) => c.at(-1));
		const r = await f.swarmPlan();
		expect(r.content[0]?.text).toMatch(/cancelled/);
		expect(f.log).not.toContain("start gguf-peek");
		expect(f.widgets.get("swarm-tray")).toBeUndefined();
		await f.commands.get("swarm")?.handler("board", f.ctx);
		expect(f.notes.at(-1)).toMatch(/No swarm is running/);
	});

	it("a stall posts an alert and leaves triage closed by default", async () => {
		const f = fakePi();
		let opened = 0;
		f.ctx.ui.custom = async () => {
			opened++;
			return undefined;
		};
		await f.commands.get("swarm")?.handler("demo stall", f.ctx);
		expect(f.messages.at(-1)?.content).toContain("Press alt+t or run /swarm triage");
		expect(opened).toBe(0);
		expect(f.status.get("swarm")).toContain("stall");
	});

	it("triage actions go to the running swarm", async () => {
		const f = fakePi();
		await f.swarmPlan();
		// The fake swarm's snapshot has no stall; triage says so instead of opening.
		await f.commands.get("swarm")?.handler("triage", f.ctx);
		expect(f.notes.at(-1)).toMatch(/No stall right now/);
	});

	it("/swarm stop stops the swarm, clears the tray and keeps the board", async () => {
		const f = fakePi();
		await f.swarmPlan();
		await f.commands.get("swarm")?.handler("stop @worker-1", f.ctx);
		expect(f.notes.at(-1)).toBe("Stopped @worker-1");
		await f.commands.get("swarm")?.handler("stop", f.ctx);
		expect(f.log).toContain("stop");
		expect(f.widgets.get("swarm-tray")).toBeUndefined();
		expect(f.notes.at(-1)).toContain("board, branches and any dirty worktrees are kept");
	});

	it("/swarm stop on a fixture keeps the board", async () => {
		const f = fakePi();
		await f.commands.get("swarm")?.handler("demo running", f.ctx);
		await f.commands.get("swarm")?.handler("stop", f.ctx);
		expect(f.widgets.get("swarm-tray")).toBeUndefined();
		expect(f.status.get("swarm")).toContain("stopped");
		expect(f.notes.at(-1)).toContain("board and worktrees are kept");
	});
});

// Load the extension in the real Pi CLI (RPC mode) and check /swarm is registered. No model calls.
describe("loads in real Pi", () => {
	it("pi --mode rpc -e src/index.ts lists the swarm command", async () => {
		const cli = resolve("node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
		const home = mkdtempSync(join(tmpdir(), "swarm-pi-home-"));
		const child = spawn(process.execPath, [cli, "--mode", "rpc", "--no-session", "-e", resolve("src/index.ts")], {
			cwd: home,
			env: { PATH: process.env.PATH, HOME: home, PI_OFFLINE: "1" },
			stdio: ["pipe", "pipe", "pipe"],
		});
		let buf = "";
		let stderr = "";
		child.stderr.on("data", (d) => {
			stderr += d;
		});
		const names = await new Promise<string[]>((res, rej) => {
			const timer = setTimeout(() => rej(new Error(`timeout; stderr: ${stderr}`)), 30_000);
			child.stdout.on("data", (d) => {
				buf += d;
				let i = buf.indexOf("\n");
				while (i >= 0) {
					const line = buf.slice(0, i);
					buf = buf.slice(i + 1);
					i = buf.indexOf("\n");
					try {
						const rec = JSON.parse(line);
						if (rec.type === "response" && rec.command === "get_commands") {
							clearTimeout(timer);
							res(rec.data.commands.map((c: { name: string }) => c.name));
						}
					} catch {}
				}
			});
			child.on("exit", (code) => rej(new Error(`pi exited ${code}; stderr: ${stderr}`)));
			child.stdin.write(`${JSON.stringify({ id: "1", type: "get_commands" })}\n`);
		});
		child.stdin.end();
		child.kill("SIGTERM");
		expect(names).toContain("swarm");
	}, 40_000);
});

describe("finishing and planning", () => {
	it("a refusal that cannot change within the turn ends it", async () => {
		const f = fakePi();
		await f.swarmPlan();
		f.seen.refusal = { refused: "swarm_finish refused again", endTurn: true };
		const r = (await f.tool("swarm_finish", { summary: "done" })) as { terminate?: boolean };
		expect(r.terminate).toBe(true);
	});

	it("a planning turn without swarm_plan is nudged once, then the user is told", async () => {
		const f = fakePi();
		await f.commands.get("swarm")?.handler("Build gguf-peek", f.ctx);
		f.handlers.get("agent_settled")?.({}, f.ctx);
		expect(f.userMessages).toHaveLength(2);
		expect(f.userMessages[1]).toMatch(/call the swarm_plan tool now/);
		f.handlers.get("agent_settled")?.({}, f.ctx);
		expect(f.userMessages).toHaveLength(2);
		expect(f.notes.at(-1)).toMatch(/did not propose a plan \(no swarm_plan call\).*\/swarm Build gguf-peek again/);
		// Later turns are left alone.
		f.handlers.get("agent_settled")?.({}, f.ctx);
		expect(f.notes.filter((n) => n.includes("did not propose a plan"))).toHaveLength(1);
	});

	it("a planning turn that calls swarm_plan is not nudged", async () => {
		const f = fakePi();
		await f.commands.get("swarm")?.handler("Build gguf-peek", f.ctx);
		await f.swarmPlan();
		f.handlers.get("agent_settled")?.({}, f.ctx);
		expect(f.userMessages).toHaveLength(1);
		expect(f.notes.some((n) => n.includes("did not propose a plan"))).toBe(false);
	});

	it("/swarm plan without a file shows its usage", async () => {
		const f = fakePi();
		await f.commands.get("swarm")?.handler("plan", f.ctx);
		await f.commands.get("swarm")?.handler("plan   ", f.ctx);
		expect(f.notes).toHaveLength(2);
		expect(f.notes[0]).toMatch(/^Usage: \/swarm plan <file>/);
	});

	it("absolute paths into the repository in briefs become repo-relative", async () => {
		const f = fakePi();
		const root = realpathSync(f.ctx.cwd);
		await f.tool("swarm_plan", {
			id: "hello",
			goal: "hello",
			members: [
				{ id: "worker-1", role: "worker", brief: `Create ${root}/hello.txt with one line` },
				{ id: "verifier", role: "verifier", brief: "Check hello.txt" },
			],
		});
		const started = f.seen.opts!.plan.members.find((m) => m.id === "worker-1")!;
		expect(started.brief).toBe("Create hello.txt with one line");
		expect(f.notes.some((n) => n.includes("Rewrote absolute paths") && n.includes("@worker-1"))).toBe(true);
	});
});

describe("swarm workspaces with and without git", () => {
	const notRepo = () => mkdtempSync(join(tmpdir(), "swarm-norepo-"));
	const unborn = () => {
		const dir = mkdtempSync(join(tmpdir(), "swarm-unborn-"));
		execFileSync("git", ["init", "-q"], { cwd: dir });
		return dir;
	};

	it("in a folder outside any repository, members get subfolders and the card says so", async () => {
		const f = fakePi();
		f.ctx.cwd = notRepo();
		await f.commands.get("swarm")?.handler("Write a haiku", f.ctx);
		expect(f.userMessages[0]).toMatch(/not a git repository: each member will work in a subfolder/);
		await f.swarmPlan();
		const plan = f.seen.opts!.plan;
		expect(plan.noGit).toBe(true);
		expect(
			new Set(
				plan.members.filter((m) => m.role !== "coordinator" && m.role !== "monitor").map((m) => m.workspace.kind),
			),
		).toEqual(new Set(["folder"]));
		expect(f.messages[0]?.content).toContain("No git repo: members work in their own subfolders");
		expect(f.selects[0]?.some((c) => /worktree|shared checkout/.test(c))).toBe(false);
	});

	for (const [name, make] of [
		["a repository with a commit", undefined],
		["a repository with no commits", unborn],
	] as const) {
		it(`in ${name}, members get worktrees`, async () => {
			const f = fakePi();
			if (make) f.ctx.cwd = make();
			await f.commands.get("swarm")?.handler("Build gguf-peek", f.ctx);
			expect(f.userMessages[0]).not.toMatch(/not a git repository/);
			await f.swarmPlan();
			const plan = f.seen.opts!.plan;
			expect(plan.noGit).toBeUndefined();
			expect(plan.snapshot).toBe(make ? true : undefined);
			expect(plan.members.filter((m) => m.role === "worker").every((m) => m.workspace.kind === "worktree")).toBe(true);
			expect(f.messages[0]?.content).not.toContain("No git repo");
			expect(f.messages[0]?.content.includes("No commits yet: worktrees branch from a snapshot")).toBe(!!make);
			expect(f.selects[0]?.includes("Use one shared checkout instead of worktrees")).toBe(!make);
		});
	}
});
