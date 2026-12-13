// 7a: the plan card shown before anything runs.

import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { SwarmPolicy } from "../policy.ts";
import { fullModelId, type PlanMember, type SwarmPlan } from "../types.ts";
import { cell, clip, type RenderKit, tokens, usd } from "./format.ts";
import { routeLabel } from "./model.ts";

/** The plan card's notice for a folder that is not in a git repository. */
export const NO_GIT_NOTICE = "No git repo: members work in their own subfolders";
/** The plan card's notice for a git repository with no commits yet. */
export const SNAPSHOT_NOTICE = "No commits yet: worktrees branch from a snapshot of your files";

export function workspaceLabel(m: PlanMember): string {
	switch (m.workspace.kind) {
		case "session":
			return "this session";
		case "worktree":
			return m.workspace.branch ?? "worktree";
		case "shared":
			return "shared checkout";
		case "folder":
			return "own subfolder";
		case "readonly":
			// Its own checkout, detached where the team branch starts: never the user's checkout.
			return "read-only checkout";
		default:
			return "rules · 0 tokens";
	}
}

export function memberCount(plan: SwarmPlan): string {
	const spawned = plan.members.filter((m) => m.role === "worker" || m.role === "verifier").length;
	const monitor = plan.members.some((m) => m.role === "monitor") ? " + monitor" : "";
	return `coordinator + ${spawned} members${monitor}`;
}

export const mergeLabel = (policy: SwarmPolicy): string =>
	policy.merge === "user"
		? "you merge verified branches; the coordinator proposes the merge"
		: "the coordinator merges verified branches after you approve";

export interface PlanCardOptions {
	expanded: boolean;
	started: boolean;
}

export function planLines(
	kit: RenderKit,
	plan: SwarmPlan,
	policy: SwarmPolicy,
	opts: PlanCardOptions,
	width: number,
): string[] {
	const t = kit.theme;
	const title =
		t.fg("toolTitle", t.bold("swarm_plan ")) + t.fg("accent", plan.id) + t.fg("muted", ` · ${memberCount(plan)}`);
	const worktrees = plan.members.filter((m) => m.workspace.kind === "worktree").length;
	if (opts.started && !opts.expanded) {
		return [
			clip(
				title +
					t.fg(
						"muted",
						` · ${fullModelId(plan.model)} · ${worktrees ? `${worktrees} worktrees` : plan.noGit ? "own subfolders, no git" : "shared checkout"}`,
					) +
					t.fg("dim", " (ctrl+o to expand)"),
				width,
			),
		];
	}
	const m = plan.model;
	const label = (s: string) => t.fg("muted", cell(s, 11));
	const narrow = width < 100;
	const lines = [title, ""];
	wrapTextWithAnsi(plan.goal, Math.max(20, width - 11)).forEach((g, i) => {
		lines.push((i === 0 ? label("goal") : " ".repeat(11)) + g);
	});
	lines.push(
		label("model") +
			fullModelId(m) +
			t.fg("muted", ` · ${routeLabel(m)} for every member and retry · ${tokens(m.contextWindow)} context`),
	);
	const shared = plan.members.some((x) => x.workspace.kind === "shared");
	lines.push(
		plan.noGit
			? label("workspace") + t.fg("warning", NO_GIT_NOTICE) + t.fg("muted", ` · board ${plan.boardPath}`)
			: label("workspace") +
					(shared ? "your checkout, shared by all workers" : "git worktree per member, your checkout untouched") +
					t.fg("muted", ` · board ${plan.boardPath}`),
	);
	if (plan.snapshot) lines.push(" ".repeat(11) + t.fg("warning", SNAPSHOT_NOTICE));
	if (!plan.noGit) lines.push(label("merge") + mergeLabel(policy));
	const cap = policy.budgetUsd ? ` · stops at ${usd(policy.budgetUsd)}` : "";
	// A local model has no per-token price, so there is no cost to estimate.
	if (plan.estimatedCostUsd !== undefined && (m.price.input > 0 || m.price.output > 0)) {
		lines.push(
			label("cost") +
				`about ${usd(plan.estimatedCostUsd)}` +
				t.fg("muted", ` at ${m.pin ?? "router"} rates ($${m.price.input} / $${m.price.output} per M in / out)${cap}`),
		);
	}
	lines.push("");
	const wsW = narrow ? 17 : 19;
	const idW = 14;
	lines.push(t.fg("dim", `${cell("member", idW) + cell("workspace", wsW)}brief`));
	// Briefs are user-editable and may span several lines: wrap each line into its own row,
	// because one render row must never contain a newline.
	const briefW = Math.max(10, width - idW - wsW);
	for (const pm of plan.members) {
		const rows = pm.brief
			.replace(/`/g, "")
			.split(/\r?\n/)
			.flatMap((l) => (l.trim() ? wrapTextWithAnsi(l, briefW) : [""]));
		rows.forEach((row, i) => {
			lines.push(
				i === 0
					? cell(t.fg("accent", `@${pm.id}`), idW) + t.fg("muted", cell(workspaceLabel(pm), wsW)) + row
					: " ".repeat(idW + wsW) + row,
			);
		});
	}
	return lines.map((l) => clip(l, width));
}

export function startChoices(plan: SwarmPlan): string[] {
	const spawned = plan.members.filter((m) => m.role === "worker" || m.role === "verifier").length;
	const worktrees = plan.members.filter((m) => m.workspace.kind === "worktree").length;
	const shared = plan.members.some((m) => m.workspace.kind === "shared");
	return [
		`Start  · spawns ${spawned} Pi members (pi --mode rpc) on ${fullModelId(plan.model)}${worktrees ? `, creates ${worktrees} worktrees` : ""}`,
		"Edit a brief",
		// Without git there are no worktrees to switch from; without a commit, no checkout to share.
		...(plan.noGit || plan.snapshot
			? []
			: [shared ? "Use a git worktree per editing worker" : "Use one shared checkout instead of worktrees"]),
		"Cancel",
	];
}

/** Toggle editing workers between their own worktrees and one shared checkout. */
export function toggleWorkspaces(plan: SwarmPlan): SwarmPlan {
	const shared = plan.members.some((m) => m.workspace.kind === "shared");
	return {
		...plan,
		members: plan.members.map((m) => {
			if (m.role !== "worker") return m;
			return shared
				? { ...m, workspace: { kind: "worktree" as const, branch: `swarm/${m.id}` } }
				: { ...m, workspace: { kind: "shared" as const } };
		}),
	};
}
