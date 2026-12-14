// Turning the coordinator's swarm_plan call into a SwarmPlan bound to the session's model.
import type { HostedModel, PlanMember, SwarmPlan } from "./types.ts";

/** The parts of Pi's model object the swarm needs. */
export interface SessionModel {
	id: string;
	provider: string;
	contextWindow?: number;
	maxTokens?: number;
	cost?: { input?: number; output?: number };
}

export interface PlanInput {
	id: string;
	goal: string;
	members: { id: string; role: "worker" | "verifier"; brief: string; workspace?: "worktree" | "shared" | "readonly" }[];
}

const THINKING = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

/** The session's model as the swarm sees it. An HF router id like `org/model:provider` splits into model and pin. */
export function hostedModelFrom(m: SessionModel): HostedModel {
	const i = m.id.lastIndexOf(":");
	const suffix = i > 0 ? m.id.slice(i + 1) : "";
	const pinned = m.provider === "huggingface" && suffix && !THINKING.has(suffix) && !suffix.includes("/");
	return {
		provider: m.provider,
		model: pinned ? m.id.slice(0, i) : m.id,
		...(pinned ? { pin: suffix } : {}),
		route: m.provider === "huggingface" ? "HF router" : m.provider,
		contextWindow: m.contextWindow ?? 0,
		maxOutputTokens: m.maxTokens ?? 0,
		price: { input: m.cost?.input ?? 0, output: m.cost?.output ?? 0 },
	};
}

export const slug = (s: string): string =>
	s
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 32) || "swarm";

/** Rough planning estimate: ~60k input and ~8k output tokens per member over a run, at uncached rates. */
export function estimateCost(model: HostedModel, members: number): number {
	return (members * (60_000 * model.price.input + 8_000 * model.price.output)) / 1e6;
}

/**
 * Bind a swarm_plan call to the session's model. With git false (the folder is not in a git
 * repository) every member gets a subfolder of its own, whatever the plan asked for: worktrees need
 * a repository. With snapshot (a repository with no commits) shared members get worktrees: the
 * user's checkout has no history to land work on.
 */
export function buildPlan(
	input: PlanInput,
	model: HostedModel,
	opts: { git?: boolean; snapshot?: boolean } = {},
): SwarmPlan {
	const git = opts.git ?? true;
	const id = slug(input.id || input.goal);
	const seen = new Set(["coordinator", "monitor"]);
	const members: PlanMember[] = [
		{
			id: "coordinator",
			role: "coordinator",
			workspace: { kind: "session" },
			brief: git
				? "Relays your instructions, answers questions and proposes the merge when @verifier signs off."
				: "Relays your instructions, answers questions and finishes the run when @verifier signs off.",
		},
	];
	for (const m of input.members) {
		const mid = slug(m.id);
		if (seen.has(mid)) throw new Error(`Duplicate or reserved member id @${mid}`);
		seen.add(mid);
		const asked = m.workspace ?? (m.role === "verifier" ? "readonly" : "worktree");
		const kind = !git ? "folder" : opts.snapshot && asked === "shared" ? "worktree" : asked;
		members.push({
			id: mid,
			role: m.role,
			workspace: kind === "worktree" ? { kind, branch: `swarm/${mid}` } : { kind },
			brief: m.brief.trim(),
		});
	}
	if (!members.some((m) => m.role === "worker")) throw new Error("A swarm needs at least one worker");
	members.push({
		id: "monitor",
		role: "monitor",
		workspace: { kind: "none" },
		brief: "Rule-based checks for stalls and missed wakes; no model calls.",
	});
	const children = members.filter((m) => m.role === "worker" || m.role === "verifier").length;
	return {
		id,
		goal: input.goal.trim(),
		model,
		members,
		boardPath: `.pi/swarms/${id}-…/`,
		estimatedCostUsd: estimateCost(model, children + 1),
		...(git ? {} : { noGit: true }),
		...(git && opts.snapshot ? { snapshot: true } : {}),
	};
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Rewrite absolute paths into the repository (root) in the briefs as repo-relative ones: each
 * member works in its own worktree, and an absolute path would send its writes into the user's
 * checkout instead. Returns the plan and the ids of the members whose briefs changed.
 */
export function relativeBriefs(plan: SwarmPlan, root: string): { plan: SwarmPlan; changed: string[] } {
	const base = root.replace(/\/+$/, "");
	if (!base) return { plan, changed: [] };
	const under = new RegExp(`${escapeRe(base)}/+`, "g");
	const bare = new RegExp(`${escapeRe(base)}(?![\\w./-])`, "g");
	const changed: string[] = [];
	const members = plan.members.map((m) => {
		const brief = m.brief.replace(under, "").replace(bare, "the repository root");
		if (brief === m.brief) return m;
		changed.push(m.id);
		return { ...m, brief };
	});
	return { plan: changed.length ? { ...plan, members } : plan, changed };
}

/** A compact swarm_plan call for the planning prompt, so a small model sees the arguments' shape. */
const planExample = (git: boolean): string =>
	JSON.stringify({
		id: "fix-parser",
		goal: "…",
		members: [
			{
				id: "worker-1",
				role: "worker",
				brief: git
					? "Owns src/parser.py; done when tests/test_parser.py passes; then @mention @verifier with the SHA."
					: "Owns parser.py in its folder; done when test_parser.py passes; then @mention @verifier with the files.",
			},
			{
				id: "verifier",
				role: "verifier",
				brief: git
					? "Runs the committed tests as they are on each handed-off commit, then runs the program on a real input for each requirement of the goal; signs off to @coordinator naming the SHA only if all pass."
					: "Runs the workers' tests as they are on each handoff, then runs the program on a real input for each requirement of the goal; signs off to @coordinator naming the files only if all pass.",
			},
		],
	});

export const planningPrompt = (goal: string, opts: { git?: boolean } = {}): string =>
	[
		`Plan a swarm for this goal: ${goal}`,
		"",
		"Use at most 3 read or ls calls first, just enough to split the work. Then your reply must be one swarm_plan",
		"tool call with a short id, the goal, and 2-4 members: workers that each own distinct files, and one verifier",
		"that runs the committed tests and checks each requirement of the goal on the real program. Each brief names the owner's files, what done looks like, and who to @mention when finished.",
		'A plan written as text does nothing: no swarm exists until swarm_plan returns "Started swarm".',
		`Example arguments: ${planExample(opts.git !== false)}`,
		...(opts.git === false
			? [
					"This folder is not a git repository: each member will work in a subfolder of its own, with no",
					"branches or commits, and may read this folder. Give each worker distinct outputs, named by their",
					"path in its own subfolder. At the end, the subfolders are copied into swarm-output/ here.",
				]
			: [
					"Name files by their path relative to the repository root (src/app.py), never by absolute path:",
					"each member works in its own checkout, so an absolute path would point outside it.",
				]),
		"Do not start editing yourself.",
	].join("\n");
