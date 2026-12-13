// Shared data model for the swarm UI and (later) the controller.
// The UI renders a SwarmSnapshot; it never reaches into processes or files directly.

export type MemberId = string;

export type MemberRole = "coordinator" | "worker" | "verifier" | "monitor";

/**
 * Member lifecycle: working during inference or tools, waiting once settled and
 * parked, stopped after a deliberate abort, killed once the process is terminated.
 * `tool` is a display sub-state of working; `starting` covers spawn; `rules` is the
 * monitor, which never runs inference.
 */
export type MemberState = "starting" | "working" | "tool" | "waiting" | "stopped" | "killed" | "rules";

export type WorkspaceKind = "session" | "worktree" | "shared" | "readonly" | "folder" | "none";

export interface Workspace {
	kind: WorkspaceKind;
	/** Branch for a worktree, or the ref a read-only member checks. */
	branch?: string;
	path?: string;
}

/** Token use and cost, in Pi's categories: `input` is uncached prompt tokens. */
export interface Usage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	costUsd: number;
}

export const ZERO_USAGE: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 };

export const addUsage = (a: Usage, b: Usage, sign = 1): Usage => ({
	input: a.input + sign * b.input,
	output: a.output + sign * b.output,
	cacheRead: a.cacheRead + sign * b.cacheRead,
	cacheWrite: a.cacheWrite + sign * b.cacheWrite,
	costUsd: a.costUsd + sign * b.costUsd,
});

/** Prompt tokens of every kind, for display. */
export const promptTokens = (u: Usage): number => u.input + u.cacheRead + u.cacheWrite;

/** Pi's usage record (an assistant message's, a compaction's) as a Usage. */
export interface PiUsage {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	cost?: { total?: number };
}
export const fromPiUsage = (u: PiUsage | undefined): Usage => ({
	input: u?.input ?? 0,
	output: u?.output ?? 0,
	cacheRead: u?.cacheRead ?? 0,
	cacheWrite: u?.cacheWrite ?? 0,
	costUsd: u?.cost?.total ?? 0,
});

/**
 * A session's total usage from its entries, summed the way Pi's get_session_stats does: assistant
 * and tool-result messages, usage entries, and compaction and branch summaries.
 */
export function sessionUsage(
	entries: readonly { type: string; usage?: PiUsage; message?: { role?: string; usage?: PiUsage } }[],
): Usage {
	let total = ZERO_USAGE;
	for (const e of entries) {
		if (e.type === "usage" || e.type === "compaction" || e.type === "branch_summary")
			total = addUsage(total, fromPiUsage(e.usage));
		else if (e.type === "message" && (e.message?.role === "assistant" || e.message?.role === "toolResult"))
			total = addUsage(total, fromPiUsage(e.message.usage));
	}
	return total;
}

export interface MemberView {
	id: MemberId;
	role: MemberRole;
	state: MemberState;
	/** One-line description of what the member is doing now. */
	activity: string;
	workspace: Workspace;
	brief: string;
	usage: Usage;
	/** Tokens in the member's current Pi context. */
	contextTokens: number;
	/** Highest post number the member has read. */
	readCursor: number;
	lastPost?: number;
	lastPostAt?: number;
	wakes: number;
	toolErrors: number;
	/** Set by the monitor when it flags this member. */
	flagged?: boolean;
}

export type PostKind = "brief" | "result" | "message" | "system" | "alert";

export interface BoardEntry {
	seq: number;
	ts: number;
	from: MemberId | "system" | "user";
	to: MemberId[];
	kind: PostKind;
	text: string;
	/** Post this one answers or refers to. */
	ref?: number;
	/** Members the post wakes, when the board's wake rules reach beyond `to` (threads, channel). */
	wake?: MemberId[];
}

/** The single model binding every member shares. */
export interface HostedModel {
	/** Pi provider id, e.g. `llamacpp`. */
	provider: string;
	/** Model id without the provider suffix, e.g. `qwen3.5-9b`. */
	model: string;
	/** HF router provider pin (the `:provider` suffix of a `huggingface` model id). Empty means unpinned. */
	pin?: string;
	/** Human label for the route: `HF router` for `huggingface`, else the provider id. */
	route: string;
	contextWindow: number;
	maxOutputTokens: number;
	/** USD per million tokens. */
	price: { input: number; output: number };
}

export interface StallAction {
	key: string;
	label: string;
	description: string;
}

export interface StallReport {
	member: MemberId;
	detectedAt: number;
	/** Time since the member last posted. */
	silentForMs: number;
	summary: string;
	/** Rules that fired, e.g. `same tool ≥ 3×`. */
	rules: string[];
	/** Who is waiting on whom. */
	waitingOn: Record<MemberId, string>;
	unread: number[];
	alertSeq: number;
	actions: StallAction[];
}

export interface PlanMember {
	id: MemberId;
	role: MemberRole;
	workspace: Workspace;
	brief: string;
}

export interface SwarmPlan {
	id: string;
	goal: string;
	model: HostedModel;
	members: PlanMember[];
	boardPath: string;
	estimatedCostUsd?: number;
	/**
	 * The folder is not in a git repository: each member works in a subfolder of its own
	 * (workspace kind "folder"), with no worktrees, team branch or merge, and the subfolders are
	 * copied into swarm-output/ at the end of the run.
	 */
	noGit?: boolean;
	/**
	 * The repository has no commits yet: worktrees branch from a snapshot of the working tree, and
	 * every editing member gets one (there is no shared checkout to land work from).
	 */
	snapshot?: boolean;
}

export interface SwarmSnapshot {
	plan: SwarmPlan;
	phase: "planned" | "running" | "stalled" | "done" | "stopped";
	startedAt: number;
	now: number;
	members: MemberView[];
	posts: BoardEntry[];
	stall?: StallReport;
	/** Monitor's last check, for the tray. */
	monitorCheckedAt?: number;
}

export const fullModelId = (m: HostedModel): string => (m.pin ? `${m.model}:${m.pin}` : m.model);

export const totals = (members: readonly MemberView[]): Usage =>
	members.reduce((acc, m) => addUsage(acc, m.usage), ZERO_USAGE);
