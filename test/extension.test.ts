import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CombinedAutocompleteProvider, Editor, type SlashCommand, type TUI } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { fixturePlan } from "../src/fixtures/gguf-peek.ts";
import { createSwarmExtension, isSleep, type LiveSwarm, type SwarmFactory } from "../src/index.ts";
import { FixtureSource } from "../src/source.ts";
import { type BoardEntry, ZERO_USAGE } from "../src/types.ts";
import { plainTheme } from "../src/ui/plain.ts";

interface Message {
	customType: string;
	content: string;
	details?: unknown;
}
type Renderer = (m: Message, o: { expanded: boolean }, t: unknown) => { render(width: number): string[] } | undefined;
interface ToolResult {
	content: { type: "text"; text: string }[];
	details?: unknown;
}
type Lines = { render(width: number): string[] };
interface Tool {
	name: string;
	defaultActive?: boolean;
	execute: (
		id: string,
		params: unknown,
		signal: unknown,
		onUpdate: ((r: ToolResult) => void) | undefined,
		ctx: unknown,
	) => Promise<ToolResult>;
	renderCall?: (args: unknown, theme: unknown, context: unknown) => Lines;
	renderResult?: (r: ToolResult, o: { expanded: boolean; isPartial: boolean }, t: unknown, c: unknown) => Lines;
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
			// Like the board: posts after `after` (all of them by default), at most `limit`.
			read: (after = 0, limit?: number) => {
				const entries = posts.filter((e) => e.seq > after).slice(0, limit);
				return { entries, last: entries.at(-1)?.seq ?? after };
			},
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

const renderTheme = { ...plainTheme, bg: (_c: string, s: string) => s };

// Renders a sent message the way Pi would, through the extension's registered renderer.
function renderMessage(f: ReturnType<typeof fakePi>, m: Message, width = 120): string[] {
	return f.renderFns.get(m.customType)?.(m, { expanded: false }, renderTheme)?.render(width) ?? [];
}

// Renders a tool's row the way Pi's tool box does: its call, then its (partial or final) result.
function renderTool(t: Tool, args: unknown, r: ToolResult | undefined, isPartial: boolean, width = 120): string[] {
	const context = { args, state: {}, isPartial, expanded: false, isError: false };
	const result = r && t.renderResult?.(r, { expanded: false, isPartial }, renderTheme, context);
	const call = t.renderCall?.(args, renderTheme, context);
	return [...(call?.render(width) ?? []), ...(result?.render(width) ?? [])];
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
	const held: Message[] = [];
	let toolRunning = false;
	// swarm_plan's partial results, as Pi draws them in its tool row while the call runs.
	const updates: ToolResult[] = [];
	const runTool = async (name: string, params: unknown) => {
		toolRunning = true;
		try {
			return await tools.get(name)!.execute("1", params, undefined, (r) => updates.push(r), ctx);
		} finally {
			toolRunning = false;
			messages.push(...held.splice(0));
		}
	};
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
		// Like Pi's sendCustomMessage: a message sent while a tool call runs is held until it ends.
		sendMessage: (m: Message) => (toolRunning ? held : messages).push(m),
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
		updates,
		planArgs,
		/** The plan card's text in swarm_plan's latest partial result. */
		card: () => updates.at(-1)?.content[0]?.text ?? "",
		swarmPlan: (goal?: string) => runTool("swarm_plan", planArgs(goal)),
		tool: runTool,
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

	// Pi's own editor and autocomplete, with the command as the extension registers it.
	describe("typing /swarm <subcommand> in Pi's editor", () => {
		const editorFor = () => {
			const command = fakePi().commands.get("swarm") as unknown as SlashCommand;
			const tui = { requestRender: () => {} } as unknown as TUI;
			const id = (t: string) => t;
			const editor = new Editor(tui, {
				borderColor: id,
				selectList: { selectedPrefix: id, selectedText: id, description: id, scrollInfo: id, noMatch: id },
			});
			editor.setAutocompleteProvider(new CombinedAutocompleteProvider([{ ...command, name: "swarm" }], tmpdir()));
			const submitted: string[] = [];
			editor.onSubmit = (text) => submitted.push(text);
			// One key at a time, as a person types, letting each autocomplete request settle.
			const type = async (keys: string) => {
				for (const k of keys) {
					editor.handleInput(k);
					for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
				}
			};
			return { editor, submitted, type };
		};

		it.each(["board", "status", "triage", "stop", "demo"])(
			"a fully typed /swarm %s runs on the first Enter",
			async (sub) => {
				const { submitted, type } = editorFor();
				await type(`/swarm ${sub}`);
				await type("\r");
				expect(submitted).toEqual([`/swarm ${sub}`]);
			},
		);

		it("a partly typed subcommand still completes on Enter, and the next Enter runs it", async () => {
			const { editor, submitted, type } = editorFor();
			await type("/swarm boa");
			expect(editor.isShowingAutocomplete()).toBe(true);
			await type("\r");
			expect(submitted).toEqual([]);
			expect(editor.getText()).toBe("/swarm board");
			await type("\r");
			expect(submitted).toEqual(["/swarm board"]);
		});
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
		expect(f.card()).toContain("Build gguf-peek");
		expect(f.card()).toContain("Qwen/Qwen3.8-27B:wafer");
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

	it("the plan card, briefs included, is on screen while the Start prompt is open", async () => {
		const f = fakePi();
		const tool = f.tools.get("swarm_plan")!;
		let atPrompt = "";
		f.answer((c) => {
			// What the transcript holds as the user decides: the messages Pi has drawn so far, and
			// this call's tool row with its latest partial result.
			atPrompt = [
				...f.messages.flatMap((m) => renderMessage(f, m)),
				...renderTool(tool, f.planArgs(), f.updates.at(-1), true),
			].join("\n");
			return c[0];
		});
		const r = await f.swarmPlan();
		for (const m of f.planArgs().members) {
			expect(atPrompt).toContain(`@${m.id}`);
			expect(atPrompt).toContain(m.brief.replace(/`/g, "").slice(0, 24));
		}
		// Once started, the row's final result is the card on one line, and no message repeats it.
		expect(f.messages.filter((m) => m.customType === "swarm-plan")).toEqual([]);
		const row = renderTool(tool, f.planArgs(), r, false).filter((l) => l.trim());
		expect(row).toHaveLength(1);
		expect(row[0]).toContain("swarm_plan gguf-peek");
		expect(row[0]).toContain("ctrl+o to expand");
	});

	it("/swarm demo plan and /swarm plan <file> show the card as a message before Start", async () => {
		const f = fakePi();
		const cards: number[] = [];
		f.answer((c) => {
			cards.push(f.messages.filter((m) => m.customType === "swarm-plan").length);
			return c.at(-1);
		});
		await f.commands.get("swarm")?.handler("demo plan", f.ctx);
		writeFileSync(join(f.ctx.cwd, "plan.json"), JSON.stringify(f.planArgs()));
		await f.commands.get("swarm")?.handler("plan plan.json", f.ctx);
		expect(cards).toEqual([1, 2]);
		expect(f.updates).toEqual([]);
	});

	it("a second plan opens pending and expanded; the first card stays started", async () => {
		const f = fakePi();
		await f.swarmPlan("First goal");
		await f.commands.get("swarm")?.handler("stop", f.ctx);
		const first = f.updates.at(-1)!;
		const tool = f.tools.get("swarm_plan")!;
		let secondCard: string[] = [];
		f.answer((c) => {
			// Render the new card while its confirmation is still open.
			secondCard = renderTool(tool, f.planArgs("Second goal"), f.updates.at(-1), true);
			return c.at(-1);
		});
		await f.swarmPlan("Second goal");
		expect(secondCard.join("\n")).toContain("Second goal");
		expect(secondCard.join("\n")).not.toContain("ctrl+o to expand");
		// The first card is the first call's final result, which records that it started.
		const started = renderTool(
			tool,
			f.planArgs("First goal"),
			{ ...first, details: { ...(first.details as object), outcome: "started" } },
			false,
		).filter((l) => l.trim());
		expect(started).toHaveLength(1);
		expect(started[0]).toContain("ctrl+o to expand");
	});

	it("Cancel starts nothing and tells the coordinator", async () => {
		const f = fakePi();
		f.answer((c) => c.at(-1));
		const r = await f.swarmPlan();
		expect(r.content[0]?.text).toMatch(/cancelled/);
		expect(renderTool(f.tools.get("swarm_plan")!, f.planArgs(), r, false).at(-1)).toBe("Cancelled");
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

describe("a coordinator waiting for members", () => {
	type Result = { content: { text: string }[]; terminate?: boolean };
	type Blocked = { block: boolean; reason: string; terminate?: boolean } | undefined;

	it("is told to end its turn when read_board finds nothing new, and the third wait (reads or sleeps) ends it", async () => {
		// The real run: read_board, bash sleep, read_board… hundreds of times in one turn.
		const f = fakePi();
		await f.swarmPlan();
		f.handlers.get("agent_start")?.({}, f.ctx);
		const call = (command: string) =>
			f.handlers.get("tool_call")?.({ toolName: "bash", input: { command } }, f.ctx) as unknown as Blocked;
		const first = (await f.tool("read_board", {})) as Result;
		expect(first.content[0]?.text).toMatch(/^No posts after #0\. Do not poll the board or sleep to wait/);
		expect(first.content[0]?.text).toContain("End your turn now.");
		expect(first.terminate).toBeUndefined();
		// Other commands run; a sleep is refused and counts as a wait.
		expect(call("git log --oneline")).toBeUndefined();
		const slept = call("sleep 30 && git log");
		expect(slept).toMatchObject({ block: true });
		expect(slept?.reason).toMatch(/^Not run: sleeping does not bring members' posts sooner\./);
		expect(slept?.terminate).toBeUndefined();
		const third = (await f.tool("read_board", {})) as Result;
		expect(third.terminate).toBe(true);
		expect(third.content[0]?.text).toContain("That is 3 waits in this turn with nothing new");
		expect(third.content[0]?.text).toContain("Your turn ends here.");
		// Every later call in the turn is refused, and asks to end it.
		const after = f.handlers.get("tool_call")?.({ toolName: "read", input: {} }, f.ctx) as unknown as Blocked;
		expect(after).toMatchObject({ block: true, terminate: true });
		expect(after?.reason).toMatch(/^Not run: your turn is over\./);
		// A new turn starts a new count, and a read that finds posts is not a wait.
		f.handlers.get("agent_settled")?.({}, f.ctx);
		f.handlers.get("agent_start")?.({}, f.ctx);
		await f.tool("post_message", { text: "@worker-1 status?" });
		const fresh = (await f.tool("read_board", {})) as Result;
		expect(fresh.terminate).toBeUndefined();
		expect(fresh.content[0]?.text).not.toContain("Do not poll");
		// The third sleep ends the turn too.
		expect(call("sleep 5")?.terminate).toBeUndefined();
		expect(call("while true; do sleep 2; done")?.terminate).toBeUndefined();
		expect(call("sleep 0.5")).toMatchObject({ block: true, terminate: true });
	});

	it("tells sleeps from other commands by the commands bash runs, not the text", () => {
		for (const c of [
			"sleep 30",
			"sleep 0.5",
			"cd x && sleep 2",
			"while :; do sleep 5; done",
			"(sleep 1)",
			// An absolute path, a variable or a quoted duration, a wrapper, a substitution, a pipe.
			"/bin/sleep 30",
			"/usr/bin/sleep 1",
			'sleep "$DELAY"',
			"sleep $((N * 2))",
			"D=3 sleep $D",
			"timeout=5; command sleep 2",
			"echo $(sleep 2)",
			"git log | sleep 1",
			"if true; then sleep 1; fi",
			// Wrappers, with their options skipped.
			"command -- sleep 30",
			"command -p sleep 30",
			"command -v sleep; sleep 30",
			"command -- -v 2>/dev/null; command -p sleep 1",
			"env -i sleep 30",
			"env -u HOME A=1 sleep 30",
			"/usr/bin/env -- sleep 30",
			"time -p sleep 30",
			"exec -a waiter sleep 30",
			"nohup -- sleep 30",
		])
			expect(isSleep(c), c).toBe(true);
		for (const c of [
			"sleepy 3",
			"git log",
			"echo asleep 3",
			"python3 sleep.py",
			// The word sleep as data: quoted, an argument, a comment, a here-document.
			"printf 'example: sleep 30\\n'",
			"rg ' sleep 30' src",
			'grep -rn "sleep 5" .',
			"echo sleep 30",
			"git log # then sleep 30",
			"cat <<EOF\nsleep 30\nEOF",
			// A wrapper's option value is not the command.
			"exec -a sleep true",
			"env -u sleep true",
			// command -v / -V only looks the command up, alone or with other flags.
			"command -v sleep",
			"command -V sleep",
			"command -pv sleep",
			"command -p -v sleep",
			"command -v sleep && echo found",
		])
			expect(isSleep(c), c).toBe(false);
	});

	it("returns every page whole, and counts reading the same position again with nothing newer as a wait", async () => {
		// Review of #26: read_board({after: 0}) returned the same page every time, and never counted.
		const f = fakePi();
		await f.swarmPlan();
		f.handlers.get("agent_start")?.({}, f.ctx);
		for (const t of ["one", "two", "three"]) await f.tool("post_message", { text: t });
		const page = async (params: { after?: number; limit?: number }) => {
			const r = (await f.tool("read_board", params)) as Result;
			return { text: r.content[0]?.text ?? "", terminate: r.terminate };
		};
		// Paging through history, one post at a time, moves forward: not a wait.
		for (const [after, post] of [
			[0, "one"],
			[1, "two"],
			[2, "three"],
		] as const) {
			const r = await page({ after, limit: 1 });
			expect(r.text, `after ${after}`).toContain(post);
			expect(r.text).not.toContain("Do not poll");
		}
		// The whole board, then the same page again with nothing newer: the posts, and a wait.
		expect((await page({ after: 0 })).text).not.toContain("Do not poll");
		const again = await page({ after: 0 });
		expect(again.text).toContain("three");
		expect(again.text).toContain("You read this same page earlier in this turn, and nothing has been posted since.");
		expect(again.text).toContain("Do not poll");
		expect(again.terminate).toBeUndefined();
		// A new post moves that position forward: not a wait.
		await f.tool("post_message", { text: "four" });
		expect((await page({ after: 0 })).text).not.toContain("Do not poll");
		// Two more polls: the third wait ends the turn, still with the page's posts.
		expect((await page({ after: 0 })).terminate).toBeUndefined();
		const third = await page({ after: 0 });
		expect(third.terminate).toBe(true);
		expect(third.text).toContain("four");
		expect(third.text).toContain("That is 3 waits in this turn with nothing new");
	});

	it("pages through history it has read before, in a later turn, with each page's posts", async () => {
		const f = fakePi();
		await f.swarmPlan();
		f.handlers.get("agent_start")?.({}, f.ctx);
		for (const t of ["one", "two", "three"]) await f.tool("post_message", { text: t });
		for (const after of [0, 1, 2]) await f.tool("read_board", { after, limit: 1 });
		f.handlers.get("agent_settled")?.({}, f.ctx);
		// A later turn reads the same history again, page by page: each comes back whole, none is a wait.
		f.handlers.get("agent_start")?.({}, f.ctx);
		for (const [after, post] of [
			[0, "one"],
			[1, "two"],
			[2, "three"],
		] as const) {
			const r = (await f.tool("read_board", { after, limit: 1 })) as Result;
			expect(r.content[0]?.text, `after ${after}`).toContain(post);
			expect(r.content[0]?.text).not.toContain("Do not poll");
			expect(r.terminate).toBeUndefined();
		}
	});

	it("leaves bash sleeps alone when no swarm runs", async () => {
		const f = fakePi();
		f.handlers.get("agent_start")?.({}, f.ctx);
		expect(f.handlers.get("tool_call")?.({ toolName: "bash", input: { command: "sleep 1" } }, f.ctx)).toBeUndefined();
	});
});

describe("the turn-end abort and the user's queued input", () => {
	// Pi's terminal UI on an extension's abort: queued messages leave the queue and go back into the
	// editor, ahead of what is typed there (interactive-mode restoreQueuedMessagesToEditor).
	function tui(f: ReturnType<typeof fakePi>, editor: string, queue: string[]) {
		const state = { editor, queue, aborts: 0 };
		Object.assign(f.ctx, {
			mode: "tui",
			hasPendingMessages: () => state.queue.length > 0,
			abort: () => {
				state.aborts++;
				const queued = state.queue.splice(0).join("\n\n");
				state.editor = [queued, state.editor].filter((t) => t.trim()).join("\n\n");
			},
		});
		Object.assign(f.ctx.ui, {
			getEditorText: () => state.editor,
			setEditorText: (t: string) => {
				state.editor = t;
			},
		});
		return state;
	}

	/** A turn that a swarm tool ended, then two replies with calls Pi ran anyway: the fallback aborts. */
	async function abortedTurn(f: ReturnType<typeof fakePi>) {
		await f.swarmPlan();
		f.handlers.get("agent_start")?.({}, f.ctx);
		f.seen.refusal = { refused: "swarm_finish refused again", endTurn: true };
		await f.tool("swarm_finish", { summary: "done" });
		const malformed = { toolResults: [{ content: [{ type: "text", text: "Validation failed for tool read_board" }] }] };
		f.handlers.get("turn_end")?.(malformed, f.ctx);
		f.handlers.get("turn_end")?.(malformed, f.ctx);
	}

	it("sends the user's queued messages once the aborted turn settles, and leaves the editor as it was", async () => {
		const f = fakePi();
		const state = tui(f, "half-typed", ["@worker-1 also add a README", "and a LICENSE"]);
		const before = f.userMessages.length;
		await abortedTurn(f);
		expect(state.aborts).toBe(1);
		expect(state.editor).toBe("half-typed");
		expect(f.userMessages).toHaveLength(before);
		f.handlers.get("agent_settled")?.({}, f.ctx);
		expect(f.userMessages.slice(before)).toEqual(["@worker-1 also add a README\n\nand a LICENSE"]);
		expect(f.notes.at(-1)).toBe("pi-swarm ended the coordinator's turn; your queued message is sent now.");
		// Only once.
		f.handlers.get("agent_settled")?.({}, f.ctx);
		expect(f.userMessages).toHaveLength(before + 1);
	});

	it("with an empty editor, sends the queued messages and leaves it empty", async () => {
		const f = fakePi();
		const state = tui(f, "", ["@verifier run it again"]);
		const before = f.userMessages.length;
		await abortedTurn(f);
		f.handlers.get("agent_settled")?.({}, f.ctx);
		expect(state.editor).toBe("");
		expect(f.userMessages.slice(before)).toEqual(["@verifier run it again"]);
	});

	it("tells the user when the queued messages cannot be told apart from the editor's text", async () => {
		const f = fakePi();
		const state = tui(f, "typed", ["queued"]);
		// The editor changes some other way as the abort restores the queue.
		const abort = (f.ctx as unknown as { abort: () => void }).abort;
		(f.ctx as unknown as { abort: () => void }).abort = () => {
			abort();
			state.editor = `${state.editor} and more`;
		};
		const before = f.userMessages.length;
		await abortedTurn(f);
		f.handlers.get("agent_settled")?.({}, f.ctx);
		expect(f.userMessages).toHaveLength(before);
		expect(state.editor).toBe("queued\n\ntyped and more");
		expect(f.notes.at(-1)).toMatch(/your queued message was moved back to the editor: press Enter to send it/);
	});

	it("with nothing queued, only aborts", async () => {
		const f = fakePi();
		const state = tui(f, "typed", []);
		const before = f.userMessages.length;
		await abortedTurn(f);
		f.handlers.get("agent_settled")?.({}, f.ctx);
		expect(state.aborts).toBe(1);
		expect(state.editor).toBe("typed");
		expect(f.userMessages).toHaveLength(before);
	});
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
		expect(f.card()).toContain("No git repo: members work in their own subfolders");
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
			expect(f.card()).not.toContain("No git repo");
			expect(f.card().includes("No commits yet: worktrees branch from a snapshot")).toBe(!!make);
			expect(f.selects[0]?.includes("Use one shared checkout instead of worktrees")).toBe(!make);
		});
	}
});
