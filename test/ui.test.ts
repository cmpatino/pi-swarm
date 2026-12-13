import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { fixturePlan, fixtureSnapshot, SCENES, type Scene } from "../src/fixtures/gguf-peek.ts";
import { DEFAULT_POLICY, type SwarmPolicy } from "../src/policy.ts";
import type { HostedModel } from "../src/types.ts";
import { BoardView } from "../src/ui/board.ts";
import { clip, duration, type RenderKit, type Th, tokens, usd } from "../src/ui/format.ts";
import { plainKit } from "../src/ui/plain.ts";
import { planLines, SNAPSHOT_NOTICE, startChoices, toggleWorkspaces } from "../src/ui/plan.ts";
import { statusText, trayLines } from "../src/ui/tray.ts";
import { TriageView } from "../src/ui/triage.ts";

// A theme that adds real escape codes, so width checks see ANSI like Pi's theme emits.
const ansiTheme: Th = {
	fg: (_c, s) => `\x1b[38;5;141m${s}\x1b[39m`,
	bold: (s) => `\x1b[1m${s}\x1b[22m`,
};
const ansiKit: RenderKit = { ...plainKit, theme: ansiTheme };
const policy: SwarmPolicy = { ...DEFAULT_POLICY };
const WIDTHS = [160, 148, 120, 100, 80, 60];
const ROWS = 42;
// A priced HF router model pinned to one provider, for the pin and cost lines.
const HOSTED: HostedModel = {
	provider: "huggingface",
	model: "Qwen/Qwen3.8-27B",
	pin: "wafer",
	route: "HF router",
	contextWindow: 262_144,
	maxOutputTokens: 32_768,
	price: { input: 0.06, output: 1.96 },
};

const plain = (lines: string[]) => lines.map((l) => stripTerminalSequences(l).trimEnd()).join("\n");

function screens(kit: RenderKit, scene: Scene, width: number): Record<string, string[]> {
	const snap = fixtureSnapshot(scene);
	const out: Record<string, string[]> = {
		plan: planLines(kit, snap.plan, policy, { expanded: true, started: false }, width),
		planCollapsed: planLines(kit, snap.plan, policy, { expanded: false, started: true }, width),
	};
	if (scene !== "plan") {
		out.tray = trayLines(kit, snap, policy, width);
		out.board = new BoardView(snap, policy).render(kit, width, ROWS);
		out.triage = new TriageView(snap).render(kit, width);
	}
	return out;
}

describe("every screen fits its width", () => {
	for (const scene of SCENES) {
		for (const width of WIDTHS) {
			it(`${scene} at ${width} columns`, () => {
				for (const [name, lines] of Object.entries(screens(ansiKit, scene, width))) {
					for (const line of lines) {
						expect(visibleWidth(line), `${name}: ${line}`).toBeLessThanOrEqual(width);
					}
				}
			});
		}
	}

	it("board fills exactly the terminal height", () => {
		for (const rows of [24, 42, 60]) {
			const lines = new BoardView(fixtureSnapshot("board"), policy).render(plainKit, 148, rows);
			expect(lines).toHaveLength(rows);
		}
	});
});

describe("screen text", () => {
	it("plan card names the hosted model, pin, merge policy and every member", () => {
		const text = plain(
			planLines(plainKit, fixturePlan(undefined, HOSTED), policy, { expanded: true, started: false }, 148),
		);
		expect(text).toContain("Qwen/Qwen3.8-27B:wafer");
		expect(text).toContain("pinned to wafer");
		expect(text).toContain("you merge verified branches; the coordinator proposes the merge");
		for (const id of ["@coordinator", "@worker-1", "@worker-2", "@verifier", "@monitor"]) expect(text).toContain(id);
		expect(text).toMatchSnapshot();
	});

	it("plan card for a local model names its provider and estimates no cost", () => {
		const text = plain(planLines(plainKit, fixturePlan(), policy, { expanded: true, started: false }, 148));
		expect(text).toContain("qwen3.5-9b · llamacpp for every member and retry · 66k context");
		expect(text).not.toMatch(/unpinned|^cost/m);
	});

	it("plan collapses to one line after start", () => {
		const lines = planLines(plainKit, fixturePlan(), policy, { expanded: false, started: true }, 148);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("2 worktrees");
	});

	it("start choices count members and worktrees, and toggle to a shared checkout", () => {
		const plan = fixturePlan();
		expect(startChoices(plan)[0]).toContain("spawns 3 Pi members");
		expect(startChoices(plan)[0]).toContain("creates 2 worktrees");
		const shared = toggleWorkspaces(plan);
		expect(startChoices(shared)[0]).not.toContain("worktrees");
		expect(startChoices(shared)[2]).toBe("Use a git worktree per editing worker");
		expect(toggleWorkspaces(shared).members).toEqual(plan.members);
	});

	it("in a repository with no commits, the card says so and offers no shared checkout", () => {
		const plan = { ...fixturePlan(), snapshot: true };
		const text = plain(planLines(plainKit, plan, policy, { expanded: true, started: false }, 148));
		expect(text).toContain(SNAPSHOT_NOTICE);
		expect(text).toContain("git worktree per member, your checkout untouched");
		expect(startChoices(plan)).toEqual([startChoices(plan)[0], "Edit a brief", "Cancel"]);
		expect(plain(planLines(plainKit, fixturePlan(), policy, { expanded: true, started: false }, 148))).not.toContain(
			SNAPSHOT_NOTICE,
		);
	});

	it("tray shows the hosted-model footer instead of slot columns", () => {
		const text = plain(trayLines(plainKit, fixtureSnapshot("running", undefined, HOSTED), policy, 148));
		expect(text).toContain("Qwen/Qwen3.8-27B:wafer · HF router · pinned to wafer · ≤2 turns at once");
		const local = plain(trayLines(plainKit, fixtureSnapshot("running"), policy, 148));
		expect(local).toContain("qwen3.5-9b · llamacpp · ≤2 turns at once");
		expect(text).not.toMatch(/slot|tok\/s|GB/);
		expect(text).toMatchSnapshot();
	});

	it("tray shows the budget when one is set", () => {
		const text = plain(
			trayLines(plainKit, fixtureSnapshot("running", undefined, HOSTED), { ...policy, budgetUsd: 2 }, 148),
		);
		expect(text).toMatch(/\$0\.\d+ of \$2\.00/);
	});

	it("stall tray points at the triage shortcut instead of opening it", () => {
		const snap = fixtureSnapshot("stall");
		const text = plain(trayLines(plainKit, snap, policy, 148));
		expect(text).toContain("⚠ stalled 6m on @worker-2");
		expect(text).toContain("alt+t triage");
		expect(statusText(plainKit.theme, snap)).toContain("⚠ stall: @worker-2 · alt+t triage");
	});

	it("board snapshot at 148×42", () => {
		const text = plain(new BoardView(fixtureSnapshot("board"), policy, 10).render(plainKit, 148, ROWS));
		expect(text).toMatch(/> +#10 /);
		expect(text).toContain("thread");
		expect(text).not.toContain("post as you");
		expect(text).toMatchSnapshot();
	});

	it("triage snapshot at 148", () => {
		const text = plain(new TriageView(fixtureSnapshot("stall")).render(plainKit, 148));
		expect(text).toContain("⚠ Stall in gguf-peek");
		expect(text).toContain("3 members are waiting on it");
		expect(text).toMatchSnapshot();
	});
});

describe("plan card", () => {
	it("wraps a multiline brief into separate rows at every width", () => {
		const base = fixturePlan();
		const plan = {
			...base,
			members: base.members.map((m) =>
				m.id === "worker-1" ? { ...m, brief: "First requirement\nSecond requirement\n\nThird after a blank line" } : m,
			),
		};
		for (const width of [148, 100, 60]) {
			const lines = planLines(ansiKit, plan, policy, { expanded: true, started: false }, width);
			for (const l of lines) {
				expect(l).not.toMatch(/[\r\n]/);
				expect(visibleWidth(l)).toBeLessThanOrEqual(width);
			}
			const text = plain(lines);
			const i = text.indexOf("@worker-1");
			const next = text.indexOf("@worker-2");
			const block = text.slice(i, next);
			for (const part of ["First requirement", "Second requirement", "Third after a blank line"]) {
				expect(block.replace(/\s+/g, " ")).toContain(part.split(" ")[0]);
			}
			expect(block.split("\n").length).toBeGreaterThanOrEqual(5);
		}
	});
});

describe("board input", () => {
	const UP = "\x1b[A";
	const DOWN = "\x1b[B";

	it("follows the newest post until the user moves", () => {
		const v = new BoardView(fixtureSnapshot("board"), policy);
		expect(v.sel).toBe(12);
		expect(v.follow).toBe(true);
		v.handleInput(UP);
		expect(v.sel).toBe(11);
		expect(v.follow).toBe(false);
		v.update(fixtureSnapshot("stall"));
		expect(v.sel).toBe(11);
		v.handleInput("f");
		expect(v.follow).toBe(true);
		expect(v.sel).toBe(22);
	});

	it("filters by member and keeps the selection visible", () => {
		const v = new BoardView(fixtureSnapshot("board"), policy);
		v.handleInput("p"); // coordinator
		expect(v.filter).toBe("coordinator");
		expect(v.visiblePosts().every((p) => p.from === "coordinator" || p.to.includes("coordinator"))).toBe(true);
		expect(v.visiblePosts().some((p) => p.seq === v.sel)).toBe(true);
	});

	it("an empty filter shows no message and gives post actions no target", () => {
		const v = new BoardView(fixtureSnapshot("board"), policy, 10);
		while (v.filter !== "monitor") v.handleInput("p");
		expect(v.visiblePosts()).toEqual([]);
		expect(v.selectedPost()).toBeUndefined();
		const text = plain(v.render(plainKit, 148, ROWS));
		expect(text).toContain("No posts from or to monitor");
		expect(text).not.toMatch(/Message · #10|Post \d+\/\d+ · #10/);
		expect(text).not.toContain("Unsigned 64-bit");
		expect(v.handleInput("o")).toBeUndefined();
		expect(v.handleInput("n")).toBeUndefined();
		v.handleInput("p"); // back to everyone: the newest post is selected again
		expect(v.selectedPost()?.seq).toBe(12);
	});

	it("expands the message, and esc collapses before closing", () => {
		const v = new BoardView(fixtureSnapshot("board"), policy, 10);
		v.handleInput("\r");
		expect(v.expanded).toBe(true);
		expect(v.handleInput("\x1b")).toBeUndefined();
		expect(v.expanded).toBe(false);
		expect(v.handleInput("\x1b")).toEqual({ type: "close" });
	});

	it("opens or nudges the selected roster member", () => {
		const v = new BoardView(fixtureSnapshot("board"), policy);
		v.handleInput("\t");
		v.handleInput(DOWN);
		expect(v.handleInput("o")).toEqual({ type: "open", member: "worker-1" });
		expect(v.handleInput("n")).toEqual({ type: "nudge", member: "worker-1" });
	});

	it("only offers posting as the user when the policy allows it", () => {
		const relay = new BoardView(fixtureSnapshot("board"), policy);
		expect(relay.handleInput("@")).toBeUndefined();
		const direct = new BoardView(fixtureSnapshot("board"), { ...policy, userPosts: "direct" });
		expect(direct.handleInput("@")).toEqual({ type: "post" });
		expect(plain(direct.render(plainKit, 148, ROWS))).toContain("post as you");
	});
});

describe("triage input", () => {
	it("selects actions by arrow, enter or key", () => {
		const v = new TriageView(fixtureSnapshot("stall"));
		v.handleInput("\x1b[B");
		expect(v.handleInput("\r")).toMatchObject({ type: "action", action: { key: "n" } });
		expect(v.handleInput("k")).toMatchObject({ type: "action", action: { key: "k" } });
		expect(v.handleInput("\x1b")).toEqual({ type: "later" });
	});
});

describe("formatters", () => {
	it("clips without a full reset, so a surrounding panel background survives", () => {
		const line = `${ansiTheme.fg("accent", "x".repeat(50))} tail`;
		const out = clip(line, 20);
		expect(visibleWidth(out)).toBe(20);
		expect(out).not.toContain("\x1b[0m");
		expect(clip("short", 20)).toBe("short");
	});

	it("formats tokens, cost and durations", () => {
		expect(tokens(999)).toBe("999");
		expect(tokens(7_900)).toBe("7.9k");
		expect(tokens(148_300)).toBe("148k");
		expect(tokens(1_250_000)).toBe("1.25M");
		expect(usd(0)).toBe("$0");
		expect(usd(0.00016)).toBe("$0.0002");
		expect(usd(0.071)).toBe("$0.071");
		expect(usd(2)).toBe("$2.00");
		expect(duration(161_000)).toBe("2m 41s");
	});
});

describe("fixtures", () => {
	it("posts are numbered in order and refs point backwards", () => {
		const snap = fixtureSnapshot("stall");
		snap.posts.forEach((p, i) => {
			expect(p.seq).toBe(i + 1);
			if (p.ref !== undefined) expect(p.ref).toBeLessThan(p.seq);
		});
	});

	it("every snapshot member is in the plan", () => {
		for (const scene of SCENES) {
			const snap = fixtureSnapshot(scene);
			const ids = new Set(snap.plan.members.map((m) => m.id));
			for (const m of snap.members) expect(ids.has(m.id)).toBe(true);
		}
	});
});
