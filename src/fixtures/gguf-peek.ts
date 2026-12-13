// Canned swarm state for `/swarm demo`: a gguf-peek run on Qwen3.5-9B served by llama.cpp, as in
// the README quickstart. Numbers are illustrative, not measured.
import { estimateCost } from "../plan.ts";
import type { BoardEntry, HostedModel, MemberView, StallReport, SwarmPlan, SwarmSnapshot, Usage } from "../types.ts";

export type Scene = "plan" | "running" | "board" | "stall";
export const SCENES: readonly Scene[] = ["plan", "running", "board", "stall"];

// What hostedModelFrom makes of the quickstart's `--provider llamacpp --model qwen3.5-9b`.
export const QWEN_LOCAL: HostedModel = {
	provider: "llamacpp",
	model: "qwen3.5-9b",
	route: "llamacpp",
	contextWindow: 65_536,
	maxOutputTokens: 16_384,
	price: { input: 0, output: 0 },
};

// Local wall-clock times so the fixture reads 14:02 in any timezone.
const at = (h: number, m: number, s = 0) => new Date(2026, 11, 10, h, m, s).getTime();
const STARTED = at(14, 1, 20);

const usage = (model: HostedModel, input: number, output: number): Usage => ({
	cacheRead: 0,
	cacheWrite: 0,
	input,
	output,
	costUsd: (input * model.price.input + output * model.price.output) / 1e6,
});

export function fixturePlan(goal?: string, model: HostedModel = QWEN_LOCAL): SwarmPlan {
	return {
		id: "gguf-peek",
		goal:
			goal?.trim() ||
			"Build a gguf-peek CLI that prints GGUF metadata and tensor stats, with pytest coverage. One worker on the reader, one on the CLI, and a verifier that runs the tests.",
		model,
		boardPath: ".pi/swarms/gguf-peek/board.jsonl",
		estimatedCostUsd: estimateCost(model, 4),
		members: [
			{
				id: "coordinator",
				role: "coordinator",
				workspace: { kind: "session" },
				brief: "splits the goal, answers you, proposes the merge when @verifier signs off",
			},
			{
				id: "worker-1",
				role: "worker",
				workspace: { kind: "worktree", branch: "swarm/worker-1" },
				brief: "gguf_peek/reader.py + tests/test_reader.py: header, KV pairs, tensor index",
			},
			{
				id: "worker-2",
				role: "worker",
				workspace: { kind: "worktree", branch: "swarm/worker-2" },
				brief: "gguf_peek/cli.py + tests/test_cli.py: `gguf-peek FILE` prints aligned tables",
			},
			{
				id: "verifier",
				role: "verifier",
				workspace: { kind: "readonly", branch: "main" },
				brief: 'on each "ready" post: pytest -q on that branch, review the diff',
			},
			{
				id: "monitor",
				role: "monitor",
				workspace: { kind: "none" },
				brief: "rule-based stall checks every 30 s; alerts you once per blocker",
			},
		],
	};
}

const POSTS: BoardEntry[] = [
	{
		seq: 1,
		ts: at(14, 2),
		from: "coordinator",
		to: ["worker-1"],
		kind: "brief",
		text: "You own `gguf_peek/reader.py` and `tests/test_reader.py`. Don't touch `cli.py`. Done = header, KV pairs and tensor index parsed, and `pytest tests/test_reader.py` green.",
	},
	{
		seq: 2,
		ts: at(14, 2),
		from: "coordinator",
		to: ["worker-2"],
		kind: "brief",
		text: "You own `gguf_peek/cli.py` and `tests/test_cli.py`. Build on @worker-1's reader API once it's posted. Print KV pairs and tensors as aligned tables.",
	},
	{
		seq: 3,
		ts: at(14, 2),
		from: "coordinator",
		to: ["verifier"],
		kind: "brief",
		text: "You're the read-only verifier. When a worker posts \"ready\", run `pytest -q` on its branch and review the diff. Don't edit files.",
	},
	{
		seq: 4,
		ts: at(14, 2),
		from: "system",
		to: [],
		kind: "system",
		text: "started 3 members on qwen3.5-9b · worktrees swarm/worker-1, swarm/worker-2 · monitor rules on",
	},
	{
		seq: 5,
		ts: at(14, 3),
		from: "worker-1",
		to: ["worker-2"],
		kind: "message",
		text: "Reader API is stubbed on `swarm/worker-1`: `read_header(path) -> GGUFHeader`, `iter_tensors()` yields `(name, shape, ggml_type, nbytes)`.",
	},
	{
		seq: 6,
		ts: at(14, 5),
		from: "coordinator",
		to: ["worker-2"],
		kind: "message",
		text: "From the user: please print sizes in GiB with 2 decimals so the output lines up with `gguf-dump`.",
	},
	{
		seq: 7,
		ts: at(14, 5),
		from: "worker-2",
		to: ["worker-1"],
		kind: "message",
		ref: 5,
		text: "Thanks (re #5). Building `cli.py` against `read_header` / `iter_tensors`; I'll rebase on your branch when you post ready.",
	},
	{
		seq: 8,
		ts: at(14, 8),
		from: "worker-1",
		to: ["verifier"],
		kind: "result",
		ref: 1,
		text: "`reader.py` ready for verification (ref #1). 14 tests pass locally. Files: `gguf_peek/reader.py`, `tests/test_reader.py` (+212 −0).",
	},
	{
		seq: 9,
		ts: at(14, 8),
		from: "verifier",
		to: ["worker-1"],
		kind: "message",
		ref: 8,
		text: "Picked up #8. Checking out `swarm/worker-1` read-only and running `pytest -q`.",
	},
	{
		seq: 10,
		ts: at(14, 9, 12),
		from: "verifier",
		to: ["worker-1"],
		kind: "result",
		ref: 8,
		text: "2 failures (ref #8). Unsigned 64-bit array values are decoded as signed:\n\n```\nFAILED tests/test_reader.py::test_u64_array_kv - assert -1 == 18446744073709551615\nFAILED tests/test_reader.py::test_tokenizer_scores_len - IndexError\n```\n\nRepro: `pytest -q tests/test_reader.py` on `swarm/worker-1` @ `3f9c2e1`. Probably `struct.unpack('<q')` where it should be `'<Q'` for GGUF type 10.",
	},
	{
		seq: 11,
		ts: at(14, 9, 13),
		from: "system",
		to: [],
		kind: "system",
		ref: 10,
		text: "woke @worker-1 (mentioned in #10) · 1 turn queued behind @worker-2",
	},
	{
		seq: 12,
		ts: at(14, 9, 40),
		from: "worker-2",
		to: ["coordinator"],
		kind: "result",
		ref: 6,
		text: "Done (re #6): sizes now print as GiB (2 dp) and the columns match `gguf-dump`.",
	},
];

const STALL_POSTS: BoardEntry[] = [
	{
		seq: 13,
		ts: at(14, 11),
		from: "worker-1",
		to: ["verifier"],
		kind: "result",
		ref: 10,
		text: "Fixed u64 decode (re #10): `'<Q'` for type 10, scores length check. `pytest -q tests/test_reader.py` 16 passed on `swarm/worker-1` @ `8b41d07`.",
	},
	{
		seq: 14,
		ts: at(14, 12),
		from: "verifier",
		to: ["coordinator"],
		kind: "result",
		ref: 13,
		text: "Signed off `swarm/worker-1` @ `8b41d07` (re #13): 16 passed, diff limited to the reader and its tests.",
	},
	{
		seq: 15,
		ts: at(14, 13),
		from: "coordinator",
		to: ["worker-2"],
		kind: "message",
		ref: 14,
		text: "Reader is signed off on `swarm/worker-1` @ `8b41d07`. Rebase onto it, then post ready for @verifier.",
	},
	{
		seq: 16,
		ts: at(14, 14),
		from: "coordinator",
		to: ["verifier"],
		kind: "message",
		text: "Once @worker-2 posts ready, review both branches together for the final sign-off.",
	},
	{
		seq: 17,
		ts: at(14, 15),
		from: "verifier",
		to: ["worker-2"],
		kind: "message",
		ref: 16,
		text: 'Standing by for "cli.py ready" (re #16).',
	},
	{
		seq: 18,
		ts: at(14, 16),
		from: "worker-2",
		to: ["coordinator"],
		kind: "message",
		ref: 15,
		text: "Rebased onto `8b41d07`. One CLI test fails after the rebase; fixing it now.",
	},
	{
		seq: 19,
		ts: at(14, 17),
		from: "worker-1",
		to: ["worker-2"],
		kind: "message",
		ref: 18,
		text: "Is the failing test `test_cli_sizes`? `iter_tensors()` now returns `nbytes` as an int, not a float (re #18).",
	},
	{
		seq: 20,
		ts: at(14, 19),
		from: "monitor",
		to: ["worker-2"],
		kind: "alert",
		text: "@worker-2 you have unread posts (#19). Read the board before the next test run.",
	},
	{
		seq: 21,
		ts: at(14, 21),
		from: "monitor",
		to: ["worker-2"],
		kind: "alert",
		text: "@worker-2 second nudge: #19 and #20 are unread.",
	},
	{
		seq: 22,
		ts: at(14, 22),
		from: "monitor",
		to: ["user"],
		kind: "alert",
		text: "Stall: @coordinator, @verifier and @worker-1 are all waiting on @worker-2, which hasn't posted for 6m and hasn't read #19–#21.",
	},
];

function member(
	model: HostedModel,
	p: Pick<MemberView, "id" | "role" | "state" | "activity" | "readCursor"> &
		Partial<MemberView> & { tokens?: [number, number] },
): MemberView {
	const plan = fixturePlan(undefined, model).members.find((m) => m.id === p.id);
	const [input, output] = p.tokens ?? [0, 0];
	return {
		workspace: plan?.workspace ?? { kind: "none" },
		brief: plan?.brief ?? "",
		usage: usage(model, input, output),
		contextTokens: 0,
		wakes: 0,
		toolErrors: 0,
		...p,
	};
}

export function fixtureSnapshot(scene: Scene, goal?: string, model: HostedModel = QWEN_LOCAL): SwarmSnapshot {
	const plan = fixturePlan(goal, model);
	const m = (p: Parameters<typeof member>[1]) => member(model, p);
	if (scene === "plan") {
		return { plan, phase: "planned", startedAt: STARTED, now: at(14, 1, 50), members: [], posts: [] };
	}
	if (scene === "running") {
		return {
			plan,
			phase: "running",
			startedAt: STARTED,
			now: at(14, 4, 1),
			monitorCheckedAt: at(14, 3, 49),
			posts: POSTS.slice(0, 5),
			members: [
				m({
					id: "coordinator",
					role: "coordinator",
					state: "working",
					activity: "answering you",
					readCursor: 5,
					tokens: [14_200, 570],
					contextTokens: 14_200,
				}),
				m({
					id: "worker-1",
					role: "worker",
					state: "working",
					activity: "editing gguf_peek/reader.py",
					readCursor: 5,
					lastPost: 5,
					lastPostAt: at(14, 3),
					tokens: [31_800, 2_900],
					contextTokens: 7_900,
					wakes: 1,
				}),
				m({
					id: "worker-2",
					role: "worker",
					state: "waiting",
					activity: "queued: 2 turns max, next up",
					readCursor: 5,
					tokens: [18_400, 1_200],
					contextTokens: 6_200,
					wakes: 1,
				}),
				m({
					id: "verifier",
					role: "verifier",
					state: "waiting",
					activity: 'parked until a "ready" post',
					readCursor: 3,
					tokens: [3_100, 140],
					contextTokens: 3_100,
					wakes: 1,
				}),
				m({ id: "monitor", role: "monitor", state: "rules", activity: "rule-based · 0 model calls", readCursor: 5 }),
			],
		};
	}
	if (scene === "board") {
		return {
			plan,
			phase: "running",
			startedAt: STARTED,
			now: at(14, 9, 41),
			monitorCheckedAt: at(14, 9, 30),
			posts: POSTS,
			members: [
				m({
					id: "coordinator",
					role: "coordinator",
					state: "waiting",
					activity: "this session · parked until you or an @mention",
					readCursor: 12,
					lastPost: 6,
					lastPostAt: at(14, 5),
					tokens: [41_300, 1_650],
					contextTokens: 16_100,
					wakes: 2,
				}),
				m({
					id: "worker-1",
					role: "worker",
					state: "working",
					activity: "fixing u64 decode in reader.py (re #10)",
					readCursor: 12,
					lastPost: 8,
					lastPostAt: at(14, 8),
					tokens: [96_400, 7_800],
					contextTokens: 23_100,
					wakes: 2,
				}),
				m({
					id: "worker-2",
					role: "worker",
					state: "waiting",
					activity: "parked after #12",
					readCursor: 12,
					lastPost: 12,
					lastPostAt: at(14, 9, 40),
					tokens: [72_900, 5_300],
					contextTokens: 19_200,
					wakes: 2,
				}),
				m({
					id: "verifier",
					role: "verifier",
					state: "tool",
					activity: "bash: pytest -q (re-run on 3f9c2e1)",
					readCursor: 12,
					lastPost: 10,
					lastPostAt: at(14, 9, 12),
					tokens: [22_700, 1_100],
					contextTokens: 9_400,
					wakes: 2,
				}),
				m({
					id: "monitor",
					role: "monitor",
					state: "rules",
					activity: "rule-based · 0 model calls · checks every 30 s",
					readCursor: 12,
				}),
			],
		};
	}
	const stall: StallReport = {
		member: "worker-2",
		detectedAt: at(14, 22),
		silentForMs: 6 * 60_000 + 10_000,
		summary:
			"@worker-2 re-ran `pytest -k cli` 12× in 6 min with the same failure and hasn't posted since #18. Its context grew from 19k to 58k tokens over those runs. It hasn't called `read_board` since #17, so it hasn't seen @worker-1's answer (#19) or either @monitor nudge (#20, #21).",
		rules: ["no post > 5m", "same tool call ≥ 3×", "nudge unread > 1m"],
		waitingOn: {
			coordinator: "@verifier · final review",
			"worker-1": "@worker-2 · answer to #19",
			"worker-2": "–  pytest -k cli ×12, same failure",
			verifier: '@worker-2 · "cli.py ready"',
			monitor: "–",
		},
		unread: [19, 20, 21],
		alertSeq: 22,
		actions: [
			{
				key: "d",
				label: "Deliver #19–#21 now",
				description: "steer the 3 unread posts into @worker-2's session before its next turn",
			},
			{
				key: "n",
				label: "Nudge again",
				description: "a third @monitor post; it hasn't read #20 or #21, so likely no effect",
			},
			{
				key: "c",
				label: "Compact its context",
				description: "summarise @worker-2's history 58k → ~10k, keep the brief and #19–#21",
			},
			{
				key: "k",
				label: "Kill & re-brief",
				description: "abort, start a fresh session from its brief + board; worktree kept",
			},
			{ key: "o", label: "Open @worker-2", description: "watch its session read-only" },
		],
	};
	return {
		plan,
		phase: "stalled",
		startedAt: STARTED,
		now: at(14, 22, 5),
		monitorCheckedAt: at(14, 22),
		posts: [...POSTS, ...STALL_POSTS],
		stall,
		members: [
			m({
				id: "coordinator",
				role: "coordinator",
				state: "waiting",
				activity: "parked · waiting on @verifier",
				readCursor: 17,
				lastPost: 16,
				lastPostAt: at(14, 14),
				tokens: [88_000, 3_400],
				contextTokens: 24_800,
				wakes: 4,
			}),
			m({
				id: "worker-1",
				role: "worker",
				state: "waiting",
				activity: "parked · waiting on @worker-2",
				readCursor: 21,
				lastPost: 19,
				lastPostAt: at(14, 17),
				tokens: [151_000, 11_200],
				contextTokens: 31_000,
				wakes: 4,
			}),
			m({
				id: "worker-2",
				role: "worker",
				state: "working",
				activity: "bash: pytest -k cli (12th run)",
				readCursor: 17,
				lastPost: 18,
				lastPostAt: at(14, 16),
				tokens: [912_000, 14_900],
				contextTokens: 58_300,
				wakes: 3,
				toolErrors: 12,
				flagged: true,
			}),
			m({
				id: "verifier",
				role: "verifier",
				state: "waiting",
				activity: 'parked until "cli.py ready"',
				readCursor: 18,
				lastPost: 17,
				lastPostAt: at(14, 15),
				tokens: [39_500, 1_900],
				contextTokens: 13_200,
				wakes: 4,
			}),
			m({
				id: "monitor",
				role: "monitor",
				state: "rules",
				activity: "alerted you at #22",
				readCursor: 22,
				lastPost: 22,
				lastPostAt: at(14, 22),
			}),
		],
	};
}
