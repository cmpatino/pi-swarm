// The swarm controller: spawns one persistent `pi --mode rpc` child per worker and verifier,
// owns the board, wakes members on @mentions, and keeps turns within the policy's limits.
// The coordinator is the user's own Pi session; its mentions are handed to the extension.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { type BoardHandler, BoardServer } from "../board/socket.ts";
import { LocalBoard } from "../board/store.ts";
import { formatEntry } from "../member.ts";
import type { SwarmPolicy } from "../policy.ts";
import { loadPrompts, memberSystemPrompt, type SwarmPrompts, section, type Vars, withoutGit } from "../prompts.ts";
import type { SwarmSource } from "../source.ts";
import {
	addUsage,
	type BoardEntry,
	fullModelId,
	type MemberId,
	type MemberState,
	type MemberView,
	type PlanMember,
	type StallReport,
	type SwarmPlan,
	type SwarmSnapshot,
	totals,
	type Usage,
	ZERO_USAGE,
} from "../types.ts";
import { type Collected, collectFolder, folderFiles, folderState, hasFiles } from "./folders.ts";
import {
	addScratchWorktree,
	addWorktree,
	type CheckoutState,
	checkoutChanges,
	checkoutState,
	cleanupWorktrees,
	findGit,
	git,
	gitWrapper,
	headSync,
	repoRoot,
	setAside,
	snapshotCommit,
	type Worktree,
} from "./git.ts";
import { checkMonitor, DEFAULT_RULES, type MonitorRules } from "./monitor.ts";
import { RpcChild, type RpcEvent } from "./rpc.ts";

export interface ControllerOptions {
	cwd: string;
	plan: SwarmPlan;
	policy: SwarmPolicy;
	/**
	 * The coordinator's usage since the run started, from its session (compaction included), in place of
	 * the sum of the responses passed to recordCoordinatorUsage.
	 */
	coordinatorUsage?: () => Usage;
	/** How to run Pi: the executable and leading arguments (e.g. node and Pi's cli.js), or one per member. */
	pi: PiCommand | ((member: PlanMember) => PiCommand);
	/** Path to src/member.ts, loaded into every child. */
	memberExtension: string;
	env?: NodeJS.ProcessEnv;
	/** Wall time, for board timestamps and display. */
	clock?: () => number;
	/**
	 * Elapsed time for the time limit, the warning, the final round and the finish window
	 * (default performance.now): monotonic, so a wall-clock step never moves the deadline.
	 */
	monotonic?: () => number;
	rules?: MonitorRules;
	monitorIntervalMs?: number;
	/**
	 * How long swarm_finish waits for members' turns in progress to end before it aborts them
	 * (default 10s): a member that is committing gets to finish the commit.
	 */
	finishGraceMs?: number;
	/** Posts that mention the coordinator, to deliver into the user's session. */
	/**
	 * Posts that mention the coordinator, to deliver into the user's session. They are handed over
	 * only between the session's turns, when the controller has admitted a new coordinator turn
	 * (`triggerTurn`, its slot reserved until setCoordinatorBusy(false)); posts that arrive
	 * mid-turn wait for it to end.
	 */
	onCoordinatorMention?: (entries: BoardEntry[], opts: { triggerTurn: boolean }) => void;
	/** A new stall alert was posted. */
	onAlert?: (report: StallReport, entry: BoardEntry) => void;
	/** The board or members changed. */
	onNotice?: (text: string) => void;
	/** Every RPC event from a member's Pi, for measuring a run (counting tool calls, say). */
	onMemberEvent?: (member: MemberId, e: RpcEvent) => void;
	/** The SWARM.md prompt layer. Default: the bundled one with the project's SWARM.md over it. */
	prompts?: SwarmPrompts;
}

export interface PiCommand {
	command: string;
	args: string[];
}

interface Member {
	plan: PlanMember;
	child?: RpcChild;
	state: MemberState;
	activity: string;
	cwd: string;
	worktree?: Worktree;
	sessionDir: string;
	generation: number;
	queued: boolean;
	turnActive: boolean;
	stopping: boolean;
	usage: Usage;
	baseUsage: Usage;
	contextTokens: number;
	wakes: number;
	turns: number;
	toolErrors: number;
	failedCalls: string[];
	lastProgressAt: number;
	lastPost?: number;
	lastPostAt?: number;
	recent: string[];
	/** Board read cursor when the current turn started, to tell a productive turn from a failed one. */
	cursorAtTurn: number;
	lastError?: string;
	/** Board posts made and read_board calls, to spot silent members. */
	posts: number;
	reads: number;
}

export interface RunResults {
	runId: string;
	swarm: string;
	goal: string;
	model: string;
	provider: string;
	pin?: string;
	outcome: "done" | "stopped" | "failed";
	summary?: string;
	startedAt: string;
	endedAt: string;
	wallMs: number;
	commit?: string;
	policy: SwarmPolicy;
	members: Record<MemberId, Usage & { wakes: number; turns: number; toolErrors: number; posts: number; reads: number }>;
	/** Workers and verifiers that never posted. */
	silent: MemberId[];
	/** The team's shared branch and its last commit. */
	branch: { name: string; commit?: string };
	prompts: { sources: string[]; hash: string };
	totals: Usage;
	posts: number;
	stalls: { member: MemberId; rules: string[]; at: string; alertSeq: number }[];
	worktrees: { removed: string[]; kept: { path: string; reason: string }[] };
	/**
	 * Set when swarm_finish was accepted for a blocker: before a timed run's time warning
	 * (minutesLeft), or before the work was done (unmet: what the finish check found missing).
	 */
	earlyFinish?: { minutesLeft?: number; unmet?: string[]; blocker: string };
	/**
	 * Set when the run stopped because it could not go on: why, what a finish still lacked, the
	 * spend and budget then, and the explanation given to the user and the coordinator.
	 */
	cannotGoOn?: { reason: string; missing: string[]; spentUsd: number; budgetUsd?: number; explanation: string };
	/** Subfolder mode: where members' folders were collected, what was copied, and what was not overwritten. */
	output?: { dir: string; copied: string[]; skipped: string[]; error?: string };
	/**
	 * In a git repository, the user's checkout when the run started and ended. `changes` is empty
	 * when nothing moved; otherwise it says what did (by a member, the coordinator or the user).
	 */
	checkout?: { root: string; before: CheckoutState; after?: CheckoutState; changes: string[] };
}

/** Where a read-only member's checkout was moved on a wake, and what was kept from it first. */
interface Followed {
	head: string;
	/** Paths put in `keptIn` (relative to the checkout). */
	kept: string[];
	keptIn?: string;
	/** Why the checkout could not be moved to `head`; it is still at `at`. */
	failed?: string;
	at?: string;
}

/** Pi tools a read-only member never gets: file edits, and codemode, which can call them. */
export const READONLY_EXCLUDED = ["edit", "write", "codemode"];

const ZERO = ZERO_USAGE;
const isChildRole = (m: PlanMember) => m.role === "worker" || m.role === "verifier";

export const runIdFor = (plan: SwarmPlan, now: number): string => {
	const d = new Date(now);
	const p = (n: number) => String(n).padStart(2, "0");
	const stamp = `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
	return `${plan.id}-${stamp}-${randomBytes(2).toString("hex")}`;
};

/**
 * Where a member works, for the {{workspace}} placeholder. `root` is the project folder; `branch`
 * the team branch, where a read-only member's checkout starts.
 */
export function workspaceText(m: PlanMember, cwd: string, noGit = false, root = cwd, branch?: string): string {
	if (noGit) {
		const others = `your teammates' folders next to it (${dirname(cwd)}/<name>)`;
		if (m.workspace.kind === "folder")
			return m.role === "verifier"
				? `your own folder at ${cwd}, for your tests and notes. Read the workers' work in ${others} and the project folder at ${root}, but never change their files: to run it, copy their files into your own folder.`
				: `your own folder at ${cwd}. Write files only there. You may read the project folder at ${root} and ${others}. When the run ends, every member's folder is copied into ${root}/swarm-output/.`;
		return `this session, in the project folder at ${root}. It is not a git repository: each member works in a folder of its own, under ${join(root, ".pi", "swarms")}.`;
	}
	const team = branch ? `\`${branch}\`` : "the team branch";
	const stay = `Run every command there and never cd out of it: the user's own checkout is not part of the run, and git works only on yours. Put temporary files in $TMPDIR, not /tmp. Never check out ${team} or a teammate's branch, because a branch checked out anywhere refuses everyone's pushes; to see another commit, use git show <sha>:<file> or git checkout --detach <sha>.`;
	switch (m.workspace.kind) {
		case "worktree":
			return `your own git worktree at ${cwd}, on branch ${m.workspace.branch}. Stay on that branch. ${stay}`;
		case "readonly":
			return `your own checkout at ${cwd}, detached, without file-editing tools. Each time you are woken it is moved to the latest commit of ${team}, so you test what landed there. Never edit project files. ${stay}`;
		case "session":
			return `this Pi session, in the user's own checkout at ${cwd}. Leave it as it is: members work in worktrees of their own.`;
		default:
			return `the shared checkout at ${cwd}. Other workers edit it too, so keep to the files you claimed.`;
	}
}

/** Values for SWARM.md placeholders, for one member of a plan. */
export function promptVars(
	plan: SwarmPlan,
	m: PlanMember,
	cwd: string,
	branch: string,
	noGit = false,
	root = cwd,
): Vars {
	const team = plan.members.filter((x) => x.role !== "monitor");
	const others = team.filter((x) => x.id !== m.id);
	const ofRole = (r: PlanMember["role"]) => team.filter((x) => x.role === r).map((x) => x.id);
	return {
		id: m.id,
		role: m.role,
		n: team.length,
		others: others.map((x) => `@${x.id} (${x.role})`).join(", "),
		goal: plan.goal,
		brief: m.brief,
		workspace: workspaceText(m, cwd, noGit, root, branch),
		branch,
		own_branch: m.workspace.branch ?? branch,
		example: others[0]?.id ?? m.id,
		coordinator: ofRole("coordinator")[0] ?? "coordinator",
		verifier: ofRole("verifier")[0] ?? "coordinator",
		workers: ofRole("worker")
			.map((id) => `@${id}`)
			.join(", "),
		finish: finishRule(ofRole("verifier")[0] ?? "coordinator", noGit ? undefined : branch),
		finish_now: finishNow(),
	};
}

/**
 * The coordinator's one rule for swarm_finish ({{finish}}). Without a time limit: once the verifier
 * has signed off (on a commit of the team branch; without git, on the workers' files as they are
 * now). With one, while more than the warning time is left the work is not done, so swarm_finish
 * is refused unless a stated blocker stops all useful work.
 */
export function finishRule(
	verifier: string,
	branch: string | undefined,
	timed?: { leftMs: number; warnMinutes: number },
): string {
	const signed = branch
		? `@${verifier} has signed off on a commit of \`${branch}\`, saying which commit`
		: `@${verifier} has signed off on the workers' files as they are now`;
	if (!timed) return `Call swarm_finish when ${signed}.`;
	return [
		`This run has a time budget: about ${minutesOf(timed.leftMs)} minutes remain.`,
		"While time remains the work is not done: keep improving the weakest results.",
		`Call swarm_finish only in the last ${timed.warnMinutes} minutes, when ${signed}; earlier calls are refused.`,
		"Only if a real blocker stops all useful work, call it earlier with blocker set to the reason, which goes on the board.",
	].join(" ");
}

/**
 * What the coordinator does on the verifier's sign-off ({{finish_now}}): finish, unless a timed run
 * is still before the window in which swarm_finish is accepted (the same check as finish()).
 */
export function finishNow(timed?: { leftMs: number; warnMinutes: number }): string {
	if (!timed || timed.leftMs <= timed.warnMinutes * 60_000) return "call swarm_finish now";
	return `do not call swarm_finish yet: hand out the next improvement or end your turn, and finish in the last ${timed.warnMinutes} minutes`;
}

const minutesOf = (ms: number) => Math.max(0, Math.round(ms / 60_000));

/**
 * Posts the coordinator may make in one turn with no member posting in between: members read them
 * only once its turn ends, so the last one ends its turn.
 */
export const COORDINATOR_POSTS_PER_TURN = 5;
/** Refused swarm_finish calls in a row, with nothing posted or landed by members between them, that end the run. */
export const REFUSALS_WITHOUT_PROGRESS = 3;
/**
 * Wakes the controller sends, in a whole run, to get going again a run in which every member has
 * stopped after a refused swarm_finish. The next time it is stuck, the run ends.
 */
export const STUCK_WAKES = 2;

/** What swarm_finish returns when it is too early to finish. */
export interface FinishRefusal {
	refused: string;
	/**
	 * End the coordinator's turn: the same refusal came twice in one turn, so calling again cannot
	 * help until a member posts (which wakes the coordinator).
	 */
	endTurn?: boolean;
}

/** Something a finish still lacks, and the members who can do something about it. */
interface Unmet {
	text: string;
	who: MemberId[];
}

/** Why a no-git sign-off whose last command did not run on the workers' files does not count. */
const UNTESTED =
	"the workers' files were not all in its folder, unchanged, both before its last command started and after it ended, so that command did not run on them (copy them in one command, then run the checks in the next).";

/** "@a", "@a and @b", "@a, @b and @c". */
const names = (ids: MemberId[]): string => {
	const at = ids.map((id) => `@${id}`);
	return at.length > 1 ? `${at.slice(0, -1).join(", ")} and ${at.at(-1)}` : (at[0] ?? "");
};

/** What the coordinator's tool call returns once the run has ended because it could not go on. */
const stuckNote = (text: string) =>
	`${text}\n\nTell the user this in plain words, then end your turn. Do not call swarm tools again: the run is over.`;

/** A member's appended system prompt, from the SWARM.md team, board and role sections. */
export function memberPrompt(
	plan: SwarmPlan,
	m: PlanMember,
	cwd: string,
	prompts: SwarmPrompts,
	branch: string,
	noGit = false,
): string {
	return memberSystemPrompt(noGit ? withoutGit(prompts) : prompts, m.role, promptVars(plan, m, cwd, branch, noGit));
}

export class SwarmController implements SwarmSource {
	readonly runId: string;
	readonly runDir: string;
	readonly plan: SwarmPlan;
	readonly board: LocalBoard;
	private server: BoardServer;
	private members = new Map<MemberId, Member>();
	private queue: MemberId[] = [];
	private listeners = new Set<() => void>();
	private phase: SwarmSnapshot["phase"] = "planned";
	private startedAt: number;
	private stall: StallReport | undefined;
	private alerted = new Set<string>();
	private stalls: RunResults["stalls"] = [];
	private monitorTimer: NodeJS.Timeout | undefined;
	private monitorCheckedAt: number | undefined;
	private coordinatorBusy = false;
	private budgetNoticed = false;
	private maxTurnCost = 0;
	private commit: string | undefined;
	private root = "";
	private clock: () => number;
	private mono: () => number;
	private coordinatorUsage: Usage = ZERO;
	// The coordinator's usage once the run is over: set when it ends with the coordinator idle, or when
	// the coordinator turn in flight at the end settles. Nothing later is the run's.
	private coordinatorFinal: Usage | undefined;
	private coordinatorQueued = false;
	private coordinatorPosts = 0;
	private branchHead: string | undefined;
	private deadline: number | undefined;
	private earlyFinish: RunResults["earlyFinish"];
	private output: RunResults["output"];
	private checkout: RunResults["checkout"];
	/** The folder of the members' git wrapper (see gitWrapper), in a git repository. */
	private gitBin: string | undefined;
	/** The run's one shutdown, shared by every caller (swarm_finish, /swarm stop, the time limit). */
	private ended: Promise<RunResults> | undefined;
	/** A swarm_finish is being checked or has been accepted: a second call is refused. */
	private finishing = false;
	/** Counts the coordinator's turns, so a refusal repeated within one turn can end it. */
	private coordinatorTurn = 0;
	private lastRefusal: { turn: number; unmet: string } | undefined;
	/** Refused finishes in a row with the same members' progress (their last post and the team head). */
	private refusals = { progress: "", count: 0 };
	/** The coordinator's posts in its current turn since a member last posted. */
	private coordinatorStreak = { turn: -1, posts: 0, refused: 0 };
	/** The explanation, once the run has ended because it could not go on (see endStuck). */
	private stuckEnd: Promise<string> | undefined;
	private stuckDetails: RunResults["cannotGoOn"];
	/**
	 * In a git repository: the commit the verifier's checkout was at when it posted each of its
	 * results to the coordinator, by post number, and whether its last bash command ended there
	 * (`tested`). A sign-off counts for the commit it was tested on, not the one its text names.
	 */
	private checkedAt = new Map<number, { at?: string; tested: boolean }>();
	/**
	 * Subfolder mode: the verifier's sign-offs, by post number. Each records the workers' files when
	 * it was posted (`state`, and each file's fingerprint in `team`), why the verifier's folder did not
	 * hold them as they were (`gap`; undefined when it did), and whether every one of them was in its
	 * folder, unchanged, both just before its last bash command started and just after it ended
	 * (`tested`). It is the folder equivalent of a git sign-off's commit: it counts only for files the
	 * verifier's last command ran on. The verifier's own files (test output, notes) do not matter.
	 */
	private covered = new Map<number, { state: string; team: Map<string, string>; gap?: Unmet; tested: boolean }>();
	/** A finish was refused while members worked: tell the coordinator when they have all stopped. */
	private wakeWhenIdle = false;
	/**
	 * The last swarm_finish refused with no member at work: what it lacked and who can act on each,
	 * and the members' progress then. Cleared by a refusal while members work.
	 */
	private stuck: { progress: string; gaps: Unmet[] } | undefined;
	/** The wakes checkStuck has sent: whom, and the members' progress when it did. */
	private stuckWakes: { who: MemberId[]; progress: string }[] = [];
	private checkingStuck = false;
	private warned = false;
	private ending = false;
	private endingAt: number | undefined;
	private lastNudgeAt = 0;
	/** The SWARM.md layer every prompt and tool description comes from. */
	/** The SWARM.md prompts; without git, their `(no git)` variants (set by start). */
	prompts: SwarmPrompts;
	/**
	 * Subfolder mode: the folder is not in a git repository (or the plan asked for folders), so
	 * each member works in a folder of its own, with no team branch.
	 */
	private noGit = false;
	/** The team's shared branch: members land work on it, and it is what the run produces. */
	readonly branch: string;
	results: RunResults | undefined;

	constructor(private opts: ControllerOptions) {
		this.clock = opts.clock ?? Date.now;
		this.mono = opts.monotonic ?? (() => performance.now());
		this.startedAt = this.clock();
		this.runId = runIdFor(opts.plan, this.startedAt);
		this.runDir = join(opts.cwd, ".pi", "swarms", this.runId);
		this.prompts = opts.prompts ?? loadPrompts(opts.cwd);
		this.branch = `swarm/${this.runId}/main`;
		// Branches are unique to the run, so a new run never reuses an old base or a retained worktree.
		this.plan = {
			...opts.plan,
			boardPath: `.pi/swarms/${this.runId}/`,
			members: opts.plan.members.map((m) =>
				m.workspace.kind === "worktree"
					? { ...m, workspace: { ...m.workspace, branch: `swarm/${this.runId}/${m.id}` } }
					: m,
			),
		};
		const roster = opts.plan.members.filter((m) => m.role !== "monitor").map((m) => m.id);
		if (!roster.includes("coordinator")) roster.unshift("coordinator");
		if (opts.plan.members.some((m) => m.role === "monitor")) roster.push("monitor");
		this.board = new LocalBoard(this.runDir, roster, this.clock, opts.policy.board ?? { wake: ["mention"] });
		this.server = new BoardServer(this.handle);
		this.board.subscribe((e) => this.onPost(e));
	}

	// ── SwarmSource ──────────────────────────────────────────────────────────

	snapshot(): SwarmSnapshot {
		const now = this.clock();
		const plan = this.plan;
		const views: MemberView[] = plan.members.map((pm) => {
			const m = this.members.get(pm.id);
			const base = {
				id: pm.id,
				role: pm.role,
				workspace: pm.workspace,
				brief: pm.brief,
				readCursor: this.board.cursors.get(pm.id) ?? 0,
				wakes: m?.wakes ?? 0,
				toolErrors: m?.toolErrors ?? 0,
				flagged: this.stall?.member === pm.id,
				lastPost: m?.lastPost ?? this.lastPostBy(pm.id)?.seq,
				lastPostAt: m?.lastPostAt ?? this.lastPostBy(pm.id)?.ts,
			};
			if (pm.role === "coordinator") {
				return {
					...base,
					state: this.coordinatorBusy ? "working" : "waiting",
					activity: this.coordinatorBusy ? "this session · working" : "this session · parked until you or an @mention",
					usage: this.coordinator(),
					contextTokens: 0,
				};
			}
			if (pm.role === "monitor") {
				return {
					...base,
					state: "rules",
					activity: `rule-based · 0 model calls · checks every ${Math.round((this.opts.monitorIntervalMs ?? 30_000) / 1000)} s`,
					usage: ZERO,
					contextTokens: 0,
				};
			}
			return {
				...base,
				state: m?.state ?? "starting",
				activity: m?.activity ?? "starting",
				usage: m?.usage ?? ZERO,
				contextTokens: m?.contextTokens ?? 0,
			};
		});
		return {
			plan,
			phase: this.phase,
			startedAt: this.startedAt,
			now,
			members: views,
			posts: [...this.board.entries],
			...(this.stall ? { stall: this.stall } : {}),
			...(this.monitorCheckedAt ? { monitorCheckedAt: this.monitorCheckedAt } : {}),
		};
	}

	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private emit(): void {
		for (const l of this.listeners) l();
	}

	private lastPostBy(id: MemberId): BoardEntry | undefined {
		for (let i = this.board.entries.length - 1; i >= 0; i--) {
			if (this.board.entries[i]?.from === id) return this.board.entries[i];
		}
		return undefined;
	}

	/**
	 * Why the verifier's reports do not sign off on `head`, or undefined when one does: a sign-off
	 * names that commit and was posted while the verifier's checkout was at it (recorded on posting).
	 */
	private async signOffGap(verifier: MemberId, reports: BoardEntry[], head: string): Promise<string | undefined> {
		for (const e of reports.slice(-20).reverse()) {
			const rec = this.checkedAt.get(e.seq);
			if (rec?.at === head && rec.tested && (await this.namesCommit([e], head))) return undefined;
		}
		const sha = head.slice(0, 7);
		const missing = `@${verifier} has not signed off on the last commit of \`${this.branch}\` (${sha})`;
		const last = reports.at(-1);
		if (!last)
			return `${missing}: a sign-off is a post to @coordinator with kind result that names ${sha}, made while its checkout is at ${sha} (each wake moves it there).`;
		const rec = this.checkedAt.get(last.seq);
		if (rec?.at !== head)
			return `${missing}: its last sign-off (#${last.seq}) was posted with its checkout at ${rec?.at?.slice(0, 7) ?? "no commit"}, so it covers that commit, not ${sha}. @mention it to check ${sha}: each wake moves its checkout there.`;
		if (!rec.tested)
			return `${missing}: its last sign-off (#${last.seq}) was posted at ${sha}, but none of its commands ran there after its checkout moved to it, so ${sha} was not tested. @mention it to run the tests at ${sha}.`;
		return `${missing}: its last sign-off (#${last.seq}) was made at ${sha} but must name that commit.`;
	}

	/** Whether any of these posts names `commit` (a SHA or a prefix of 7 or more hex digits of it). */
	private async namesCommit(posts: BoardEntry[], commit: string): Promise<boolean> {
		for (const e of posts.slice(-20).reverse()) {
			for (const sha of new Set(e.text.match(/\b[0-9a-f]{7,40}\b/gi) ?? [])) {
				const named = await git(this.root, "rev-parse", "--verify", "-q", `${sha}^{commit}`).catch(() => undefined);
				if (named === commit) return true;
			}
		}
		return false;
	}

	/** The content of the workers' folders, as one hash, in subfolder mode. */
	private workersState(): string {
		return folderState(this.plan.members.filter((m) => m.role === "worker").map((m) => this.folderOf(m.id)));
	}

	/**
	 * Subfolder mode: why the verifier's folder does not hold the workers' files as they are now, or
	 * undefined when it does. Each worker file must be in it at the same path with the same content
	 * (the verifier's own extra files do not matter). Two workers with different files at one path
	 * cannot both be covered: the run would deliver both, so the coordinator must settle which counts.
	 */
	private coverage(verifier: MemberId, team = this.teamFiles()): Unmet | undefined {
		const clip = (xs: string[]) =>
			xs.length > 4 ? `${xs.slice(0, 4).join(", ")} and ${xs.length - 4} more` : xs.join(", ");
		const conflicts = [...team].filter(([, versions]) => versions.size > 1);
		if (conflicts.length)
			return {
				text: `${conflicts
					.slice(0, 3)
					.map(([rel, versions]) => `${names([...versions.values()].flat())} have different versions of ${rel}`)
					.join(
						"; ",
					)}, so the run would deliver more than one. The worker who does not own the file deletes its copy, then @${verifier} copies the files again and checks them.`,
				who: ["coordinator"],
			};
		const mine = folderFiles(this.folderOf(verifier));
		const missing: string[] = [];
		const differ: string[] = [];
		for (const [rel, versions] of team) {
			const [hash, owners] = [...versions][0]!;
			const at = `${rel} (@${owners[0]}'s)`;
			if (!mine.has(rel)) missing.push(at);
			else if (mine.get(rel) !== hash) differ.push(at);
		}
		if (!missing.length && !differ.length) return undefined;
		const what = [
			differ.length ? `${clip(differ)} ${differ.length === 1 ? "is" : "are"} not the same in its folder` : "",
			missing.length ? `${clip(missing)} ${missing.length === 1 ? "is" : "are"} not in its folder` : "",
		]
			.filter(Boolean)
			.join(", and ");
		return {
			text: `@${verifier} did not check the workers' files as they are: ${what}. It copies each worker's folder into its own unchanged (cp -r <their folder>/. .), runs the checks there, then signs off again.`,
			who: [verifier],
		};
	}

	/** Subfolder mode: the workers' files, by path, with each version's fingerprint and its owners. */
	private teamFiles(): Map<string, Map<string, MemberId[]>> {
		const team = new Map<string, Map<string, MemberId[]>>();
		for (const w of this.plan.members.filter((m) => m.role === "worker")) {
			for (const [rel, hash] of folderFiles(this.folderOf(w.id))) {
				const versions = team.get(rel) ?? new Map<string, MemberId[]>();
				versions.set(hash, [...(versions.get(hash) ?? []), w.id]);
				team.set(rel, versions);
			}
		}
		return team;
	}

	/**
	 * Subfolder mode: why no sign-off of the verifier's covers the workers' files as they are now, or
	 * undefined when one does (see `covered`).
	 */
	private coverageGap(verifier: MemberId, reports: BoardEntry[]): Unmet | undefined {
		const state = this.workersState();
		for (const e of reports.slice(-20).reverse()) {
			const r = this.covered.get(e.seq);
			if (r && !r.gap && r.tested && r.state === state) return undefined;
		}
		const v = [verifier];
		const last = reports.at(-1);
		const r = last && this.covered.get(last.seq);
		if (!last || !r)
			return { text: `@${verifier} has not signed off (a post to @coordinator with kind result).`, who: v };
		if (r.state !== state)
			return { text: `Files in the workers' folders changed after @${verifier}'s sign-off (#${last.seq}).`, who: v };
		if (r.gap) return { text: `@${verifier}'s sign-off (#${last.seq}) does not count: ${r.gap.text}`, who: r.gap.who };
		return {
			text: `@${verifier}'s sign-off (#${last.seq}) does not count: ${UNTESTED} @mention it to run the checks again and sign off.`,
			who: v,
		};
	}

	/** A member's own folder in subfolder mode. */
	private folderOf(id: MemberId): string {
		return join(this.runDir, "folders", id);
	}

	/**
	 * Subfolder mode, at the end of the run: copy each member's folder into
	 * swarm-output/<run>/<member>/ in the project, never overwriting a file that is there.
	 */
	private collectOutputs(): NonNullable<RunResults["output"]> {
		const dir = join(this.opts.cwd, "swarm-output", this.runId);
		const all: Collected = { copied: [], skipped: [], failed: [] };
		for (const m of this.plan.members.filter(isChildRole)) {
			const got = collectFolder(this.folderOf(m.id), join(dir, m.id), this.opts.cwd);
			all.copied.push(...got.copied.map((f) => join(m.id, f)));
			all.skipped.push(...got.skipped.map((f) => join(m.id, f)));
			all.failed.push(...got.failed.map((f) => ({ ...f, path: join(m.id, f.path) })));
		}
		return {
			dir,
			copied: all.copied,
			skipped: all.skipped,
			...(all.failed.length
				? { error: `could not copy ${all.failed.map((f) => `${f.path} (${f.error})`).join(", ")}` }
				: {}),
		};
	}

	// ── Start ────────────────────────────────────────────────────────────────

	/** Create worktrees, spawn every member, post the briefs. A partial failure tears everything down. */
	async start(): Promise<void> {
		const plan = this.plan;
		const root = await repoRoot(this.opts.cwd);
		this.root = root ?? this.opts.cwd;
		const folders = plan.members.some((m) => m.workspace.kind === "folder");
		this.commit = root
			? await git(root, "rev-parse", "--verify", "-q", "HEAD^{commit}").catch(() => undefined)
			: undefined;
		// A repository with no commits yet: branch from a snapshot of the working tree instead. Only
		// run files are left out: a project's own .pi/ (SWARM.md, settings) is in the snapshot, as it
		// is in HEAD once committed. The user's checkout has no history to land work on, so buildPlan
		// gave shared members worktrees.
		if (root && !this.commit && !folders) {
			if (plan.members.some((m) => m.workspace.kind === "shared"))
				throw new Error("A shared checkout needs a commit to land on; give each editing member a worktree");
			this.commit = await snapshotCommit(root, join(this.runDir, "base.index"), [
				"**/.pi/swarms/**",
				"**/swarm-output/**",
			]);
		}
		if (!this.commit && plan.members.some((m) => m.workspace.kind === "worktree"))
			throw new Error("Worktrees need a git repository; run /swarm inside one or use a shared checkout");
		// Outside a repository there is no team branch: members work in folders of their own
		// (buildPlan gave them "folder" workspaces).
		this.noGit = !this.commit || folders;
		if (this.noGit) this.prompts = withoutGit(this.prompts);
		if (root && this.commit) await git(root, "branch", this.branch, this.commit);
		if (this.opts.policy.timeLimitMinutes) this.deadline = this.mono() + this.opts.policy.timeLimitMinutes * 60_000;
		// Keep run files (board, sessions, worktrees) out of the user's git status.
		const ignore = join(this.opts.cwd, ".pi", "swarms", ".gitignore");
		if (!existsSync(ignore)) writeFileSync(ignore, "*\n");
		if (root) {
			this.gitBin = gitWrapper(this.runDir);
			// The user's checkout as the run found it, to tell them at the end if anything moved it.
			const before = await checkoutState(root, `refs/heads/swarm/${this.runId}/`).catch(() => undefined);
			if (before) this.checkout = { root, before, changes: [] };
		}
		this.board.writeJson("plan.json", {
			runId: this.runId,
			...plan,
			commit: this.commit,
			branch: this.branch,
			policy: this.opts.policy,
			prompts: { sources: this.prompts.sources, hash: this.prompts.hash },
		});
		writeFileSync(join(this.runDir, "tools.json"), JSON.stringify(this.prompts.tools));
		const socket = await this.server.listen();

		const spawned: Member[] = [];
		try {
			for (const pm of plan.members.filter(isChildRole)) {
				let cwd = this.root;
				let worktree: Worktree | undefined;
				if (pm.workspace.kind === "worktree") {
					worktree = await addWorktree(this.root, this.runDir, pm.id, pm.workspace.branch!, this.commit!);
					cwd = worktree.path;
				} else if (pm.workspace.kind === "folder") {
					cwd = this.folderOf(pm.id);
					mkdirSync(cwd, { recursive: true });
				} else if (pm.workspace.kind === "readonly") {
					// A checkout of its own, never the user's; with nothing to check out, a folder of its own.
					if (this.commit) {
						worktree = await addScratchWorktree(this.root, this.runDir, pm.id, this.commit);
						cwd = worktree.path;
					} else {
						cwd = this.folderOf(pm.id);
						mkdirSync(cwd, { recursive: true });
					}
				}
				const m: Member = {
					plan: pm,
					state: "starting",
					activity: "starting",
					cwd,
					worktree,
					sessionDir: join(this.runDir, "sessions", pm.id),
					generation: 1,
					queued: false,
					turnActive: false,
					stopping: false,
					usage: ZERO,
					baseUsage: ZERO,
					contextTokens: 0,
					wakes: 0,
					turns: 0,
					toolErrors: 0,
					failedCalls: [],
					lastProgressAt: this.clock(),
					recent: [],
					cursorAtTurn: 0,
					posts: 0,
					reads: 0,
				};
				this.members.set(pm.id, m);
				spawned.push(m);
			}
			const results = await Promise.allSettled(spawned.map((m) => this.spawnChild(m, socket)));
			const failed = results
				.map((r, i) => ({ r, m: spawned[i]! }))
				.filter((x) => x.r.status === "rejected")
				.map((x) => `@${x.m.plan.id}: ${(x.r as PromiseRejectedResult).reason?.message ?? x.r}`);
			if (failed.length) throw new Error(`Could not start ${failed.join("; ")}`);
		} catch (err) {
			await Promise.allSettled(spawned.map((m) => m.child?.stop(2000)));
			const trees = spawned.flatMap((m) => (m.worktree ? [m.worktree] : []));
			if (trees.length) await cleanupWorktrees(this.root, trees);
			await this.server.close();
			this.phase = "stopped";
			this.board.postSync("system", { kind: "system", text: `Start failed: ${(err as Error).message}` });
			this.writeResults("failed", (err as Error).message);
			this.emit();
			throw err;
		}

		this.phase = "running";
		this.writeMembers();
		for (const pm of plan.members.filter(isChildRole)) {
			this.board.postSync("coordinator", { to: [pm.id], kind: "brief", text: pm.brief });
		}
		const trees = spawned.filter((m) => m.worktree).map((m) => m.worktree!.branch);
		this.board.postSync("system", {
			kind: "system",
			text: `started ${spawned.length} members on ${fullModelId(plan.model)} · ${trees.length ? `worktrees ${trees.join(", ")}` : this.noGit ? `no git repo: members work in their own subfolders of ${join(this.runDir, "folders")}` : "shared checkout"}`,
		});
		const every = this.opts.monitorIntervalMs ?? 30_000;
		this.monitorTimer = setInterval(() => this.runMonitor(), every);
		this.monitorTimer.unref?.();
		this.emit();
	}

	/**
	 * A member with a worktree of its own has git pinned to it: GIT_DIR and GIT_WORK_TREE name its
	 * worktree, so a git command run from anywhere (after a cd, or by a script) acts on the member's
	 * checkout and never on the user's. The member's guardrail gets the run's branch names.
	 */
	private gitPin(m: Member, scratch: string): NodeJS.ProcessEnv {
		const wt = m.worktree;
		if (!wt?.gitDir) return {};
		const path = this.opts.env?.PATH ?? process.env.PATH;
		const real = findGit(path);
		// Inside a repository nested in the worktree or scratch folder (a submodule, a test's own
		// repository), the wrapper lifts the pin so git finds that repository.
		const wrapper =
			real && this.gitBin
				? {
						PATH: [this.gitBin, path].filter(Boolean).join(delimiter),
						PI_SWARM_GIT: real,
						PI_SWARM_GIT_DIR: wt.gitDir,
						PI_SWARM_WORKTREE: realpathSync(wt.path),
						PI_SWARM_SCRATCH_DIR: realpathSync(scratch),
					}
				: {};
		return {
			...wrapper,
			GIT_DIR: wt.gitDir,
			GIT_WORK_TREE: wt.path,
			PI_SWARM_REFS: `swarm/${this.runId}/`,
			PI_SWARM_OWN_BRANCH: wt.branch,
			PI_SWARM_TEAM_BRANCH: this.branch,
			// Every member's own branch: only its owner may check it out, reset or delete it.
			PI_SWARM_BRANCHES: this.plan.members
				.flatMap((x) => (x.workspace.kind === "worktree" && x.workspace.branch ? [x.workspace.branch] : []))
				.join(" "),
		};
	}

	private async spawnChild(m: Member, socket: string): Promise<void> {
		const plan = this.plan;
		const pi = typeof this.opts.pi === "function" ? this.opts.pi(m.plan) : this.opts.pi;
		const args = [
			...pi.args,
			"--mode",
			"rpc",
			"--no-extensions",
			"--no-skills",
			"--no-prompt-templates",
			"--no-themes",
			"-e",
			this.opts.memberExtension,
			"--provider",
			plan.model.provider,
			"--model",
			fullModelId(plan.model),
			"--session-dir",
			m.sessionDir,
			"--append-system-prompt",
			// {{finish}} is the run's live rule, timed or not, in every section the controller renders.
			memberSystemPrompt(this.prompts, m.plan.role, {
				...promptVars(plan, m.plan, m.cwd, this.branch, this.noGit, this.root),
				...this.finishVars(),
			}),
			// Read-only members cannot edit files; their commands run in a scratch checkout.
			...(m.plan.workspace.kind === "readonly" ? ["--exclude-tools", READONLY_EXCLUDED.join(",")] : []),
		];
		const gen = m.generation;
		const scratch = join(this.runDir, "scratch", m.plan.id);
		mkdirSync(scratch, { recursive: true });
		const child = new RpcChild({
			command: pi.command,
			args,
			cwd: m.cwd,
			env: {
				...process.env,
				...this.opts.env,
				PI_SWARM_SOCKET: socket,
				PI_SWARM_MEMBER: m.plan.id,
				PI_SWARM_TOOLS: join(this.runDir, "tools.json"),
				// A private temp folder: the member may write there and nowhere else outside its workspace.
				PI_SWARM_SCRATCH: scratch,
				TMPDIR: scratch,
				TMP: scratch,
				TEMP: scratch,
				...this.gitPin(m, scratch),
				// A verifier's sign-off counts only where its last command ran: it reports that commit.
				...(m.plan.role === "verifier" && !this.noGit ? { PI_SWARM_REPORT_HEAD: "1" } : {}),
				// Without git, the state of its own folder there: a sign-off counts only for files it ran on.
				...(m.plan.role === "verifier" && this.noGit ? { PI_SWARM_REPORT_FOLDER: "1" } : {}),
			},
			onEvent: (e) => {
				if (m.generation === gen) this.onEvent(m, e);
			},
			onExit: (code, stderr) => {
				if (m.generation !== gen) return;
				const wasStopping = m.stopping;
				m.turnActive = false;
				m.state = wasStopping ? "stopped" : "killed";
				m.activity = wasStopping
					? "stopped"
					: `exited (${code ?? "signal"}) ${stderr.split("\n").filter(Boolean).at(-1) ?? ""}`;
				if (!wasStopping && this.phase === "running") {
					this.board.postSync("system", { kind: "system", text: `@${m.plan.id} exited unexpectedly: ${m.activity}` });
				}
				this.pump();
				this.emit();
			},
		});
		m.child = child;
		child.start();
		// A cheap command proves the child is up and its extension loaded.
		await child.send({ type: "get_state" });
		m.state = "waiting";
		m.activity = "ready";
	}

	// ── Board traffic ────────────────────────────────────────────────────────

	private handle: BoardHandler = async (member, req) => {
		const m = this.members.get(member);
		if (!m) throw new Error(`@${member} is not a member of this swarm`);
		if (req.op === "post") {
			this.board.checkRules(member, req.draft.text ?? "");
			const entry = this.board.postSync(member, req.draft);
			m.posts++;
			// From a member's session (not a test's or the controller's post): the sign-off counts only
			// if the member's last command ended at the commit its checkout is at now.
			const rec = this.checkedAt.get(entry.seq);
			if (rec) rec.tested = rec.at !== undefined && req.tested === rec.at;
			// Without git: the workers' files were in its folder, unchanged, all through its last command.
			const cov = this.covered.get(entry.seq);
			if (cov) {
				const ran = req.ran;
				cov.tested =
					ran !== undefined && [...cov.team].every(([rel, fp]) => ran.before[rel] === fp && ran.after[rel] === fp);
			}
			const note = await this.signOffNote(entry);
			return note ? { entry, note } : { entry };
		}
		if (req.op === "read") {
			m.reads++;
			const since = req.since ?? this.board.cursors.get(member) ?? 0;
			const page = this.board.readSync(since, member, req.limit);
			const note = page.entries.length
				? await this.behindNote(m)
				: "Nothing new. Do not poll the board: once your work is posted, call swarm_wait, and a mention wakes you.";
			return note ? { page, note } : { page };
		}
		// park: if a mention landed after the member last read, hand it over instead of parking. It
		// is a wake within the turn: a read-only member's checkout follows the team branch, as on a wake.
		const unread = this.board.unreadFor(member);
		if (unread.length) {
			const entries = this.board.entries.filter((e) => unread.includes(e.seq));
			this.board.markRead(member, unread.at(-1)!);
			const note = this.checkoutNote(await this.followTeam(m, `wait-${m.wakes}-`));
			return note ? { parked: false, unread: entries, note } : { parked: false, unread: entries };
		}
		m.activity = req.reason ? `parked · ${req.reason}` : "parked until an @mention";
		return { parked: true, unread: [] };
	};

	private onPost(e: BoardEntry): void {
		const author = this.members.get(e.from);
		// A sign-off in subfolder mode speaks for the folders as they are now (later edits undo it), and
		// only if the verifier's folder holds the workers' files as they are.
		const report = author?.plan.role === "verifier" && e.kind === "result" && e.to.includes("coordinator");
		if (report && this.noGit && author) {
			const team = this.teamFiles();
			const gap = this.coverage(author.plan.id, team);
			this.covered.set(e.seq, {
				state: this.workersState(),
				team: new Map([...team].map(([rel, versions]) => [rel, [...versions.keys()][0]!])),
				tested: true,
				...(gap ? { gap } : {}),
			});
		}
		// Read now, before anything else runs: the checkout the sign-off was made in.
		else if (report && author) this.checkedAt.set(e.seq, { at: headSync(author.cwd), tested: true });
		if (author) {
			this.coordinatorStreak.posts = 0;
			this.coordinatorStreak.refused = 0;
			author.lastProgressAt = e.ts;
			author.lastPost = e.seq;
			author.lastPostAt = e.ts;
			if (this.stall?.member === e.from) this.clearStall();
		}
		for (const id of e.wake ?? e.to) {
			if (id === "coordinator") this.wakeCoordinator();
			else this.wake(id);
		}
		this.emit();
	}

	/**
	 * A mention of the coordinator: a coordinator wake is queued behind the same turn limit and
	 * budget as member wakes. Posts that arrive while the user's session is mid-turn stay unread
	 * until that turn ends and a new one is admitted, so a turn that finishes the run leaves them
	 * undelivered, and no turn starts outside the limits.
	 */
	private wakeCoordinator(): void {
		if (this.phase === "stopped" || this.phase === "done" || this.stuckEnd) return;
		if (!this.board.unreadFor("coordinator").length) return;
		if (this.coordinatorQueued) return;
		this.coordinatorQueued = true;
		this.queue.push("coordinator");
		this.pump();
	}

	private deliverToCoordinator(triggerTurn: boolean): void {
		const unread = this.board.unreadFor("coordinator");
		if (!unread.length) return;
		const entries = this.board.entries.filter((e) => unread.includes(e.seq));
		this.board.markRead("coordinator", unread.at(-1)!);
		this.opts.onCoordinatorMention?.(entries, { triggerTurn });
	}

	/**
	 * The user's session started or settled a turn. Its turns count toward maxActiveTurns; call this
	 * before start() if the session is already mid-turn (it is, when swarm_plan starts the swarm).
	 */
	setCoordinatorBusy(busy: boolean): void {
		if (this.results) {
			// The run is over: the turn that was in flight at the end has settled (or a new one began).
			this.coordinatorFinal ??= this.coordinator();
			this.coordinatorBusy = busy;
			return;
		}
		this.coordinatorBusy = busy;
		// A wake queued for the coordinator waits for this turn to end (pump skips it while busy).
		if (busy) this.coordinatorTurn++;
		else {
			this.pump();
			this.endIfBudgetHeld();
		}
		this.emit();
	}

	/** The coordinator's usage in this run: its session totals when known, else the reported responses. */
	private coordinator(): Usage {
		return this.coordinatorFinal ?? this.opts.coordinatorUsage?.() ?? this.coordinatorUsage;
	}

	/**
	 * Usage of a completed coordinator response. With `coordinatorUsage` set, its totals replace the
	 * running sum; either way results.json is rewritten if the run already ended, as long as the
	 * coordinator turn in flight at the end has not settled.
	 */
	recordCoordinatorUsage(delta: Usage): void {
		if (this.coordinatorFinal) return;
		this.coordinatorUsage = addUsage(this.coordinatorUsage, delta);
		if (this.results) {
			this.results.members.coordinator = { ...this.results.members.coordinator!, ...this.coordinator() };
			this.results.totals = totals(
				Object.values(this.results.members).map((u) => ({ usage: u }) as unknown as MemberView),
			);
			this.board.writeJson("results.json", this.results);
		}
		this.emit();
	}

	/** Post as the coordinator (the user's session). */
	/** A post by the coordinator (the user's session), under the same board rules as members. */
	post(draft: Parameters<LocalBoard["postSync"]>[1]): BoardEntry {
		this.board.checkRules("coordinator", draft.text ?? "");
		const entry = this.board.postSync("coordinator", draft);
		this.coordinatorPosts++;
		return entry;
	}

	/** The coordinator's placeholder values, with the run's live finish rule. */
	private coordinatorVars(): Vars {
		const pm = this.plan.members.find((m) => m.role === "coordinator") ?? {
			id: "coordinator",
			role: "coordinator" as const,
			workspace: { kind: "session" as const },
			brief: "",
		};
		const vars = promptVars(this.plan, pm, this.root || this.opts.cwd, this.branch, this.noGit, this.root);
		return { ...vars, ...this.finishVars() };
	}

	/** The coordinator's prompt from SWARM.md (team, board, role: coordinator), for the user's session. */
	coordinatorPrompt(): string {
		return memberSystemPrompt(this.prompts, "coordinator", this.coordinatorVars());
	}

	/**
	 * SWARM.md's `wake: coordinator`, sent with the board posts that wake the coordinator: the finish
	 * rule and the next action. Empty when a project switches the section off.
	 */
	coordinatorWake(): string {
		return section(this.prompts, "wake: coordinator", this.coordinatorVars()) ?? "";
	}

	/** Milliseconds left in a timed run; undefined without a time limit or before it starts. */
	timeLeftMs(): number | undefined {
		return this.deadline === undefined ? undefined : Math.max(0, this.deadline - this.mono());
	}

	/** A timed run's time left and finish window; undefined without a time limit or in the final round. */
	private timed(): { leftMs: number; warnMinutes: number } | undefined {
		const leftMs = this.timeLeftMs();
		return leftMs === undefined || this.ending ? undefined : { leftMs, warnMinutes: this.opts.policy.warnMinutes };
	}

	/** The coordinator's rule for swarm_finish right now, with the time left in a timed run. */
	finishRule(): string {
		const verifier = this.plan.members.find((m) => m.role === "verifier")?.id ?? "coordinator";
		const leftMs = this.timeLeftMs();
		return finishRule(
			verifier,
			this.noGit ? undefined : this.branch,
			leftMs === undefined ? undefined : { leftMs, warnMinutes: this.opts.policy.warnMinutes },
		);
	}

	/** {{finish}} and {{finish_now}} for the run right now. */
	private finishVars(): Vars {
		return { finish: this.finishRule(), finish_now: finishNow(this.timed()) };
	}

	/** Vars for a run-wide section (keep-going, time-warning, final), addressed to the coordinator. */
	private runVars(minutes?: number): Vars {
		const pm = this.plan.members.find((m) => m.role === "coordinator");
		const base = pm
			? promptVars(this.plan, pm, this.root, this.branch, this.noGit, this.root)
			: { branch: this.branch, goal: this.plan.goal };
		return {
			...base,
			...this.finishVars(),
			...(minutes !== undefined ? { minutes: Math.max(0, Math.round(minutes)) } : {}),
		};
	}

	/**
	 * The final round: post the SWARM.md final section to every member and the coordinator and stop
	 * nudging. The caller waits for the turns to settle, then stops the run.
	 */
	finalRound(): BoardEntry | undefined {
		this.ending = true;
		const text = section(this.prompts, "final", this.runVars());
		if (!text) return undefined;
		const to = this.board.roster.filter((id) => id !== "monitor");
		return this.board.postSync("system", { kind: "system", to, text });
	}

	/** True when no member is mid-turn or queued and the coordinator is idle. */
	idle(): boolean {
		return (
			!this.coordinatorBusy &&
			!this.coordinatorQueued &&
			this.queue.length === 0 &&
			[...this.members.values()].every((m) => !m.turnActive && !m.queued)
		);
	}

	// ── Wakes and turns ──────────────────────────────────────────────────────

	/** Queue one wake. Repeated mentions while queued or mid-turn collapse into this one. */
	wake(id: MemberId): void {
		const m = this.members.get(id);
		if (!m?.child || m.child.exited || m.stopping || this.phase === "stopped" || this.phase === "done") return;
		// A run ending because it cannot go on: its explanation names members, but wakes no one.
		if (this.stuckEnd) return;
		if (m.turnActive || m.queued) return;
		m.queued = true;
		this.queue.push(id);
		this.pump();
	}

	private activeTurns(): number {
		let n = this.coordinatorBusy ? 1 : 0;
		for (const m of this.members.values()) if (m.turnActive) n++;
		return n;
	}

	spent(): number {
		return (
			totals([...this.members.values()].map((m) => ({ usage: m.usage }) as MemberView)).costUsd +
			this.coordinator().costUsd
		);
	}

	/** Stop dispatching before the cap: keep room for every turn in flight plus the next one. */
	private budgetAllows(turns = this.activeTurns() + 1): boolean {
		const cap = this.opts.policy.budgetUsd;
		if (!cap) return true;
		const p = this.plan.model.price;
		const reserve = Math.max(this.maxTurnCost, (20_000 * p.input + 2_000 * p.output) / 1e6);
		return this.spent() + reserve * turns < cap;
	}

	/**
	 * Why no member can take another turn, or undefined while one can: none is mid-turn, and the
	 * budget has no room for even one more turn, or (with `gone`) no worker or verifier is running.
	 */
	private cannotGoOn(gone = true): string | undefined {
		if (this.ended || this.phase === "planned") return undefined;
		const ms = [...this.members.values()];
		if (ms.some((m) => m.turnActive)) return undefined;
		if (!this.budgetAllows(1)) {
			const cap = this.opts.policy.budgetUsd ?? 0;
			return `the budget is spent ($${this.spent().toFixed(3)} of $${cap.toFixed(2)}), so no member can be woken`;
		}
		if (gone && !ms.some((m) => m.child && !m.child.exited && !m.stopping))
			return "no worker or verifier is running any more, so no one can be woken";
		return undefined;
	}

	/** What members have done so far: their last post, and the team branch's head or the workers' files. */
	private async progress(): Promise<string> {
		const posted = Math.max(0, ...[...this.members.values()].map((m) => m.lastPost ?? 0));
		return `${posted}:${this.noGit ? this.workersState() : await this.teamHead()}`;
	}

	/**
	 * True when nothing is left to happen on its own: no turn in progress or queued (the coordinator's
	 * included), no post waiting for a member or the coordinator to read it (the monitor retries those
	 * wakes), and no wake promised for when members stop.
	 */
	private settled(): boolean {
		if (!this.idle() || this.wakeWhenIdle) return false;
		if (this.board.unreadFor("coordinator").length) return false;
		return [...this.members.values()].every(
			(m) => !m.child || m.child.exited || m.stopping || !this.board.unreadFor(m.plan.id).length,
		);
	}

	/**
	 * A run is stuck when swarm_finish was refused and then everyone stopped, with no wake pending:
	 * nobody will act again on their own. The monitor checks on each of its rounds (every 30 s by
	 * default), which leaves a turn that has just ended time for what follows it. Wake whoever can unblock it, with what the finish lacked:
	 * the coordinator when members have changed something since the refusal (so it can try again),
	 * otherwise the members the refusal names. At most STUCK_WAKES wakes in a run, never the same one
	 * twice with nothing changed in between; after that the run ends as one that cannot go on.
	 */
	private async checkStuck(): Promise<void> {
		const refused = this.stuck;
		if (!refused || this.checkingStuck || this.ended || this.finishing || !this.settled()) return;
		if (this.phase !== "running" && this.phase !== "stalled") return;
		this.checkingStuck = true;
		try {
			const progress = await this.progress();
			if (this.stuck !== refused || this.ended || this.finishing || !this.settled()) return;
			const running = (id: MemberId) => {
				const m = this.members.get(id);
				return id === "coordinator" || Boolean(m?.child && !m.child.exited && !m.stopping);
			};
			const named = [...new Set(refused.gaps.flatMap((g) => g.who))].filter(running);
			const changed = progress !== refused.progress;
			const who = changed || !named.length ? ["coordinator"] : named;
			const last = this.stuckWakes.at(-1);
			const again = last && last.progress === progress && last.who.join() === who.join();
			// The reasons name members; without the @, the post wakes only those it is for.
			const lacked = refused.gaps.map((g) => `- ${g.text.replace(/@([\w-]+)/g, "$1")}`).join("\n");
			if (again || this.stuckWakes.length >= STUCK_WAKES) {
				const woken = this.stuckWakes.map((w) => names(w.who)).join(", then ");
				await this.endStuck(
					`swarm_finish was refused, then every member stopped with nothing left to wake them${woken ? `, and waking ${woken} with the reason changed nothing that lets it finish` : ""}`,
				);
				return;
			}
			this.stuckWakes.push({ who, progress });
			const text = changed
				? `@coordinator every member has stopped since swarm_finish was refused for:\n${lacked}\n\nMembers have posted or changed files since. If the verifier has now signed off on the latest work, call swarm_finish; otherwise @mention who must act. Nothing else will wake anyone.`
				: `${names(who)} swarm_finish was refused, and every member has stopped, so the run is stuck until you act. It lacked:\n${lacked}\n\n${who[0] === "coordinator" ? "@mention the members who must act on it now." : "Do what it needs now, then post what you did and mention the coordinator."}`;
			this.board.postSync("system", { kind: "system", to: who, text });
		} finally {
			this.checkingStuck = false;
		}
	}

	/** The coordinator is idle and the budget holds every member: nothing can happen, so end the run. */
	private endIfBudgetHeld(): void {
		if (this.coordinatorBusy) return;
		const why = this.cannotGoOn(false);
		if (why) void this.endStuck(why);
	}

	/**
	 * End a run that cannot go on (cannotGoOn, or finishes refused with no progress), once: stop it
	 * and say in plain words why, what is still missing for a finish, the budget left and what the
	 * user can do. The text goes on the board, to the user, and back to the coordinator's tool call.
	 */
	private endStuck(why: string): Promise<string> {
		this.stuckEnd ??= (async () => {
			const missing = await this.missing();
			const cap = this.opts.policy.budgetUsd;
			const spent = this.spent();
			const head = this.noGit ? undefined : await this.teamHead();
			const work = this.noGit
				? `the members' folders are copied into swarm-output/${this.runId}/`
				: `the team branch \`${this.branch}\`${head ? ` (at ${head.slice(0, 7)})` : ""} and the members' branches are kept`;
			const next = [
				...(cap && !this.budgetAllows(1) ? ["raise budgetUsd in .pi/swarm.json and start a new run"] : []),
				missing.length
					? "check the work yourself (run its tests and the program) before you merge it"
					: "merge it: nothing was missing for a finish",
			];
			const text = [
				`The swarm stopped because it cannot go on: ${why}.`,
				missing.length ? `Still missing for a finish:\n${missing.map((u) => `- ${u}`).join("\n")}` : "",
				cap
					? `Spent $${spent.toFixed(3)} of the $${cap.toFixed(2)} budget ($${Math.max(0, cap - spent).toFixed(3)} left).`
					: `Spent $${spent.toFixed(3)}.`,
				`The work is not lost: ${work}. You can ${next.join(", or ")}.`,
			]
				.filter(Boolean)
				.join("\n\n");
			this.board.postSync("system", { kind: "system", to: [], text });
			this.stuckDetails = {
				reason: why,
				missing,
				spentUsd: Math.round(spent * 1e6) / 1e6,
				...(cap ? { budgetUsd: cap } : {}),
				explanation: text,
			};
			await this.stop(`Stopped: ${why}.`);
			this.opts.onNotice?.(text);
			return text;
		})();
		return this.stuckEnd;
	}

	/** What a finish needs that the run does not have yet, without waiting for turns to settle. */
	private async missing(): Promise<string[]> {
		return (await this.finishCheck(0)).filter((u) => !u.includes("still working"));
	}

	/**
	 * After each attempt by the coordinator to post, sent (`failed` undefined) or refused by the
	 * board's rules (`failed` is why): when the run cannot go on, end it; when the coordinator can
	 * post no more in this run, or has tried COORDINATOR_POSTS_PER_TURN times in this turn with no
	 * member posting, end its turn. Undefined when it may go on.
	 */
	async afterCoordinatorPost(failed?: string): Promise<{ note: string; endTurn: true } | undefined> {
		if (this.stuckEnd) return { note: stuckNote(await this.stuckEnd), endTurn: true };
		const why = this.cannotGoOn();
		if (why) return { note: stuckNote(await this.endStuck(why)), endTurn: true };
		if (this.ended) return undefined;
		if (this.coordinatorStreak.turn !== this.coordinatorTurn)
			this.coordinatorStreak = { turn: this.coordinatorTurn, posts: 0, refused: 0 };
		const streak = this.coordinatorStreak;
		const n = ++streak.posts;
		if (failed) streak.refused++;
		if (failed && this.board.postsLeft("coordinator") === 0)
			return {
				note: "You have used all of your posts for this run, so posting again cannot help. Your turn ends here. Members' posts still wake you: call swarm_finish once the verifier has signed off on the latest work.",
				endTurn: true,
			};
		if (n < COORDINATOR_POSTS_PER_TURN) return undefined;
		const refused = streak.refused ? ` (${streak.refused} of them refused by the board)` : "";
		return {
			note: `That is ${n} posts in this turn${refused} with no reply from a member: members read them only once your turn ends, and their replies wake you then. Your turn ends here.`,
			endTurn: true,
		};
	}

	private pump(): void {
		// The coordinator's wake waits while its session is mid-turn: it keeps its place in the queue.
		const waiting = this.coordinatorBusy && this.queue.includes("coordinator");
		if (waiting) this.queue = this.queue.filter((q) => q !== "coordinator");
		try {
			this.admit();
		} finally {
			if (waiting) this.queue.unshift("coordinator");
		}
	}

	private admit(): void {
		while (this.queue.length && this.activeTurns() < this.opts.policy.maxActiveTurns) {
			if (!this.budgetAllows()) {
				if (!this.budgetNoticed) {
					this.budgetNoticed = true;
					const cap = this.opts.policy.budgetUsd ?? 0;
					this.board.postSync("system", {
						kind: "system",
						text: `budget: $${this.spent().toFixed(3)} spent of $${cap.toFixed(2)}; no new turns will start. ${this.queue.length} wake(s) held.`,
					});
					this.opts.onNotice?.(
						`Swarm budget reached ($${this.spent().toFixed(3)} of $${cap.toFixed(2)}); wakes are held.`,
					);
				}
				this.endIfBudgetHeld();
				return;
			}
			const id = this.queue.shift()!;
			if (id === "coordinator") {
				this.coordinatorQueued = false;
				if (!this.board.unreadFor("coordinator").length) continue;
				// Reserve the slot now; the session reports the turn's end with setCoordinatorBusy(false).
				this.coordinatorBusy = true;
				this.deliverToCoordinator(true);
				continue;
			}
			const m = this.members.get(id);
			if (!m) continue;
			m.queued = false;
			if (!m.child || m.child.exited || m.stopping) continue;
			void this.startTurn(m);
		}
	}

	private wakeMessage(m: Member, latest?: Followed): string {
		const unread = this.board.unreadFor(m.plan.id);
		const which = unread.length ? `#${unread.join(", #")}` : "the board";
		const wake = section(this.prompts, "wake", {
			...promptVars(this.plan, m.plan, m.cwd, this.branch, this.noGit, this.root),
			...this.finishVars(),
		});
		return [`New posts for you on the swarm board: ${which}.`, this.checkoutNote(latest), wake]
			.filter(Boolean)
			.join("\n\n");
	}

	/** Where a read-only member's checkout is after following the team branch, and what was kept. */
	private checkoutNote(latest: Followed | undefined): string | undefined {
		if (!latest) return undefined;
		const sha = latest.head.slice(0, 7);
		const at = latest.failed
			? `Your checkout could not be moved to ${sha}, the latest commit of \`${this.branch}\` (${latest.failed}); it is still at ${latest.at?.slice(0, 7) ?? "its last commit"}. Run git checkout --detach ${this.branch} there, then the committed tests as they are and the program on a real input; a sign-off must name ${sha}.`
			: `Your checkout is now at ${sha}, the latest commit of \`${this.branch}\`. Run the committed tests there as they are, and the program on a real input; a sign-off must name ${sha}.`;
		const kept =
			latest.kept.length && latest.keptIn
				? `Before moving it, the files you changed there and your files at paths that commit now tracks were put in ${latest.keptIn}: ${latest.kept.slice(0, 5).join(", ")}${latest.kept.length > 5 ? ` and ${latest.kept.length - 5} more` : ""}.`
				: undefined;
		return [at, kept].filter(Boolean).join("\n\n");
	}

	/** The team branch's latest commit, or undefined without one. */
	private teamHead(): Promise<string | undefined> {
		return git(this.root, "rev-parse", "--verify", "-q", `${this.branch}^{commit}`).catch(() => undefined);
	}

	/**
	 * For a read-only member reading the board mid-turn: its checkout moves only on a wake (or a
	 * swarm_wait that hands it posts), so say when the team branch has moved past it.
	 */
	private async behindNote(m: Member): Promise<string | undefined> {
		if (m.plan.workspace.kind !== "readonly" || !m.worktree || this.noGit) return undefined;
		const head = await this.teamHead();
		const at = headSync(m.cwd);
		if (!head || at === head) return undefined;
		return `Your checkout is at ${at?.slice(0, 7) ?? "no commit"}, not at ${head.slice(0, 7)}, the latest commit of \`${this.branch}\`. To check ${head.slice(0, 7)}, run git checkout --detach ${this.branch} first; a sign-off counts only for the commit your checkout is at when you post it.`;
	}

	/**
	 * For the verifier's sign-off (a result to the coordinator): when its checkout was not at the
	 * team branch's latest commit, say so in the post's result. Such a sign-off does not count.
	 */
	private async signOffNote(e: BoardEntry): Promise<string | undefined> {
		const cov = this.covered.get(e.seq);
		if (cov) {
			if (cov.gap) return `This sign-off does not count: ${cov.gap.text}`;
			if (!cov.tested)
				return `This sign-off does not count: ${UNTESTED.replace("its folder", "your folder").replace("its last command", "your last command")} Run the checks there again now, then post your sign-off again.`;
			return undefined;
		}
		const rec = this.checkedAt.get(e.seq);
		if (!rec) return undefined;
		const at = rec.at;
		const head = await this.teamHead();
		if (!head) return undefined;
		const sha = head.slice(0, 7);
		if (at === head)
			return rec.tested
				? undefined
				: `Your checkout moved to ${sha} after your last command ran, so nothing you ran tested ${sha} and this sign-off does not count. Run the committed tests and the program there now, then post your sign-off again naming ${sha}.`;
		return `Your checkout is at ${at?.slice(0, 7) ?? "no commit"}, not at ${sha}, the latest commit of \`${this.branch}\`, so this sign-off does not count for ${sha}. Run git checkout --detach ${this.branch}, run the committed tests and the program there, and post your sign-off again naming ${sha}.`;
	}

	/**
	 * A read-only member's checkout follows the team branch: each time it is woken, the controller
	 * checks out the branch's latest commit there, detached, so the verifier tests what landed with
	 * no git of its own (a 9B model tried folders, new branches and remotes to reach it). Files it
	 * changed there, and its own files and repositories at paths the commit now tracks, are first
	 * put in a fresh folder under the run's `kept/` (see setAside); its other untracked files stay.
	 * When the checkout cannot be moved, the board and the wake message say why. Undefined when there
	 * is no commit to follow.
	 */
	private async followTeam(m: Member, label = `wake-${m.wakes}-`): Promise<Followed | undefined> {
		if (m.plan.workspace.kind !== "readonly" || !m.worktree || this.noGit) return undefined;
		const head = await this.teamHead();
		if (!head) return undefined;
		const at = await git(m.cwd, "rev-parse", "HEAD").catch(() => undefined);
		if (at === head) return { head, kept: [] };
		// A fresh folder of the controller's, outside the member's scratch: nothing it made can redirect the copies.
		let aside: Awaited<ReturnType<typeof setAside>> = { dir: undefined, kept: [] };
		try {
			aside = await setAside(m.cwd, head, join(this.runDir, "kept", m.plan.id), label);
			if (aside.error) throw new Error(`could not keep your files first: ${aside.error}`);
			await git(m.cwd, "checkout", "-q", "--force", "--detach", head);
			return { head, kept: aside.kept, keptIn: aside.dir };
		} catch (err) {
			const failed = ((err as { stderr?: string }).stderr || (err as Error).message).trim().split("\n")[0]!;
			this.board.postSync("system", {
				kind: "system",
				text: `@${m.plan.id}'s checkout could not follow \`${this.branch}\` to ${head.slice(0, 7)}: ${failed}`,
			});
			return { head, kept: aside.kept, keptIn: aside.dir, failed, at };
		}
	}

	private async startTurn(m: Member): Promise<void> {
		m.turnActive = true;
		m.wakes++;
		m.turns++;
		m.state = "working";
		m.activity = "woken";
		m.lastProgressAt = this.clock();
		m.cursorAtTurn = this.board.cursors.get(m.plan.id) ?? 0;
		m.lastError = undefined;
		this.emit();
		try {
			const latest = await this.followTeam(m);
			const r = await m.child!.prompt(this.wakeMessage(m, latest), false);
			if (r.disposition === "handled") m.turnActive = false;
		} catch (err) {
			m.turnActive = false;
			m.state = "waiting";
			m.activity = `wake failed: ${(err as Error).message}`;
		}
		this.pump();
		this.emit();
	}

	private onEvent(m: Member, e: RpcEvent): void {
		this.opts.onMemberEvent?.(m.plan.id, e);
		switch (e.type) {
			case "agent_start":
				m.state = "working";
				break;
			case "tool_execution_start": {
				m.state = "tool";
				const args = JSON.stringify(e.args ?? {});
				m.activity = `${e.toolName}: ${args.length > 60 ? `${args.slice(0, 59)}…` : args}`;
				break;
			}
			case "tool_execution_end": {
				m.state = "working";
				if (e.isError) {
					m.toolErrors++;
					m.failedCalls.push(`${e.toolName}`);
					m.failedCalls = m.failedCalls.slice(-10);
				} else m.failedCalls = [];
				break;
			}
			case "tool_execution_start_args":
				break;
			case "message_end": {
				const msg = e.message as
					| { role?: string; content?: unknown; stopReason?: string; errorMessage?: string }
					| undefined;
				if (msg?.role === "assistant" && msg.stopReason === "error") {
					m.lastError = msg.errorMessage ?? "model error";
				}
				if (msg?.role === "assistant" && Array.isArray(msg.content)) {
					const text = msg.content
						.filter((c: { type?: string }) => c.type === "text")
						.map((c: { text?: string }) => c.text ?? "")
						.join("")
						.trim();
					if (text) m.recent = [...m.recent, text].slice(-5);
				}
				break;
			}
			case "agent_settled":
				void this.onSettled(m, Boolean(e.aborted));
				break;
		}
		this.emit();
	}

	private async onSettled(m: Member, aborted: boolean): Promise<void> {
		m.turnActive = false;
		m.state = m.stopping ? "stopped" : "waiting";
		if (aborted && !m.stopping) m.activity = "aborted";
		else if (!m.activity.startsWith("parked")) m.activity = "parked";
		try {
			const s = await m.child!.stats();
			const before = m.usage.costUsd;
			m.usage = addUsage(m.baseUsage, { ...s.tokens, costUsd: s.cost });
			this.maxTurnCost = Math.max(this.maxTurnCost, m.usage.costUsd - before);
			m.contextTokens = s.contextUsage?.tokens ?? m.contextTokens;
		} catch {
			// The child may be exiting; keep the last numbers.
		}
		if (m.lastError) {
			m.activity = `error: ${m.lastError.split("\n")[0]!.slice(0, 80)}`;
			m.toolErrors++;
		}
		this.writeMembers();
		this.endIfBudgetHeld();
		// A post that raced with parking still gets its wake, but only after a turn that read the
		// board: a turn that failed before reading is left to the monitor's slower retry.
		const progressed = (this.board.cursors.get(m.plan.id) ?? 0) > m.cursorAtTurn;
		if (!m.stopping && progressed && this.board.unreadFor(m.plan.id).length) this.wake(m.plan.id);
		this.pump();
		if (this.wakeWhenIdle && !this.ended && [...this.members.values()].every((x) => !x.turnActive && !x.queued)) {
			this.wakeWhenIdle = false;
			this.board.postSync("system", {
				kind: "system",
				to: ["coordinator"],
				text: "Every member has ended its turn. If the work is done and verified, call swarm_finish now.",
			});
		}
		this.emit();
	}

	// ── Monitor ──────────────────────────────────────────────────────────────

	runMonitor(): void {
		if (this.phase !== "running" && this.phase !== "stalled") return;
		const now = this.clock();
		this.monitorCheckedAt = now;
		const finding = checkMonitor(
			{
				now,
				posts: this.board.entries,
				done: false,
				members: [...this.members.values()].map((m) => ({
					id: m.plan.id,
					state: m.state,
					lastProgressAt: m.lastProgressAt,
					failedCalls: m.failedCalls,
					unread: this.board.unreadFor(m.plan.id),
				})),
			},
			this.opts.rules ?? DEFAULT_RULES,
		);
		for (const id of finding.rewake) this.wake(id);
		// A refused finish's recovery comes first: it says what the finish lacked, which a generic
		// keep-going nudge does not (timedNudges sends none while it is pending).
		void this.checkStuck();
		this.timedNudges(now);
		if (finding.stall && finding.key && !this.alerted.has(finding.key)) {
			this.alerted.add(finding.key);
			const r = finding.stall;
			const text = `Stall: ${r.summary} Rules hit: ${r.rules.join(", ")}. Press alt+t or run /swarm triage.`;
			const author = this.board.roster.includes("monitor") ? "monitor" : "system";
			const entry = this.board.postSync(author, { kind: "alert", text });
			this.stall = { ...r, alertSeq: entry.seq };
			this.stalls.push({ member: r.member, rules: r.rules, at: new Date(now).toISOString(), alertSeq: entry.seq });
			this.phase = "stalled";
			this.opts.onAlert?.(this.stall, entry);
		}
		this.emit();
	}

	/** Time warning before the deadline; keep-going for the coordinator when everyone is parked. */
	private timedNudges(now: number): void {
		// The deadline and the grace period run on the monotonic clock; `now` (wall) is for the board.
		const mono = this.mono();
		const left = this.deadline !== undefined ? this.deadline - mono : undefined;
		// Time is up: one final round, then stop once everyone is idle or the grace period ends.
		if (left !== undefined && left <= 0) {
			if (!this.ending) {
				this.finalRound();
				this.endingAt = mono;
			} else if (this.idle() || mono - (this.endingAt ?? mono) >= this.opts.policy.finalMinutes * 60_000) {
				void this.stop("Time limit reached");
			}
			return;
		}
		if (this.ending) return;
		const to = this.board.roster.filter((id) => id !== "monitor");
		if (left !== undefined && !this.warned && left <= this.opts.policy.warnMinutes * 60_000) {
			this.warned = true;
			const text = section(this.prompts, "time-warning", this.runVars(left / 60_000));
			if (text) this.board.postSync("system", { kind: "system", to, text });
			return;
		}
		if (!this.opts.policy.keepGoing || (left !== undefined && left <= 0)) return;
		// A refused finish is pending recovery (checkStuck): its wakes, which carry the reasons, or its end.
		if (this.stuck) return;
		// Everyone parked for a full monitor interval: send the coordinator back to work.
		const quietFor = Math.min(now - this.lastNudgeAt, now - (this.board.entries.at(-1)?.ts ?? now));
		if (!this.idle() || quietFor < (this.opts.monitorIntervalMs ?? 30_000)) return;
		const text = section(this.prompts, "keep-going", this.runVars(left !== undefined ? left / 60_000 : undefined));
		if (!text) return;
		this.lastNudgeAt = now;
		this.board.postSync("system", { kind: "system", to: ["coordinator"], text });
	}

	private clearStall(): void {
		this.stall = undefined;
		if (this.phase === "stalled") this.phase = "running";
	}

	// ── Triage and control ───────────────────────────────────────────────────

	/** Steer unread posts into a member's session now, or wake it if parked. */
	async deliver(id: MemberId): Promise<string> {
		const m = this.members.get(id);
		if (!m?.child) return `@${id} has no session`;
		const unread = this.board.unreadFor(id);
		if (!unread.length) return `@${id} has nothing unread`;
		if (!m.turnActive) {
			this.wake(id);
			return `Woke @${id} for #${unread.join(", #")}`;
		}
		const entries = this.board.entries.filter((e) => unread.includes(e.seq));
		await m.child.send({
			type: "steer",
			message: `New board posts for you:\n\n${entries.map(formatEntry).join("\n\n")}`,
		});
		this.board.markRead(id, unread.at(-1)!);
		this.clearStall();
		this.emit();
		return `Delivered #${unread.join(", #")} to @${id}`;
	}

	nudge(id: MemberId): string {
		const author = this.board.roster.includes("monitor") ? "monitor" : "system";
		const e = this.board.postSync(author, {
			to: [id],
			text: `@${id} reminder: read the board and post where you are.`,
		});
		return `Nudged @${id} (#${e.seq})`;
	}

	async compact(id: MemberId): Promise<string> {
		const m = this.members.get(id);
		if (!m?.child) return `@${id} has no session`;
		if (m.turnActive) await m.child.abort().catch(() => {});
		await m.child.compact();
		this.clearStall();
		this.emit();
		return `Compacted @${id}'s context`;
	}

	/** Abort and replace a member with a fresh session from its brief and the board. Worktree kept. */
	async replace(id: MemberId): Promise<string> {
		const m = this.members.get(id);
		if (!m) return `@${id} is not a member`;
		m.stopping = true;
		await m.child?.stop(3000);
		m.baseUsage = m.usage;
		m.generation++;
		m.stopping = false;
		m.queued = false;
		m.turnActive = false;
		m.failedCalls = [];
		m.sessionDir = join(this.runDir, "sessions", `${id}-${m.generation}`);
		await this.spawnChild(m, this.server.path);
		this.board.markRead(id, 0);
		this.board.cursors.set(id, 0);
		this.clearStall();
		this.board.postSync("system", { kind: "system", text: `replaced @${id} with a fresh session` });
		this.wake(id);
		return `Replaced @${id}; it will re-read its brief and the board`;
	}

	recent(id: MemberId): string[] {
		return this.members.get(id)?.recent ?? [];
	}

	/** Stop one member (abort, then end its process). The board and its worktree stay. */
	async stopMember(id: MemberId): Promise<string> {
		const m = this.members.get(id);
		if (!m?.child) return `@${id} is not running`;
		m.stopping = true;
		this.queue = this.queue.filter((q) => q !== id);
		if (m.turnActive) await m.child.abort().catch(() => {});
		await m.child.stop(3000);
		m.state = "stopped";
		m.activity = "stopped by you";
		this.board.postSync("system", { kind: "system", text: `stopped @${id}` });
		this.emit();
		return `Stopped @${id}`;
	}

	/**
	 * What still stands between the run and a finish, for swarm_finish: members with a turn in
	 * progress, no member work (a commit on the team branch, or files in each worker's folder), and no
	 * verifier sign-off that covers the latest work.
	 */
	async finishCheck(graceMs = this.opts.finishGraceMs ?? 10_000): Promise<string[]> {
		return (await this.finishGaps(graceMs)).map((u) => u.text);
	}

	/** finishCheck, with the members who can do something about each gap (none while turns run). */
	private async finishGaps(graceMs: number): Promise<Unmet[]> {
		const unmet: Unmet[] = [];
		// A member that has just posted is often still ending its turn (parking): give turns in
		// progress the grace period to settle before counting them.
		const end = Date.now() + graceMs;
		const settling = () => [...this.members.values()].some((m) => m.turnActive || m.queued);
		while (settling() && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
		const busy = [...this.members.values()].filter((m) => m.turnActive || m.queued).map((m) => `@${m.plan.id}`);
		if (busy.length)
			unmet.push({
				text: `${busy.join(", ")} ${busy.length === 1 ? "is" : "are"} still working (a turn is in progress).`,
				who: [],
			});
		const verifier = this.plan.members.find((m) => m.role === "verifier")?.id;
		// Only a verifier's result post to the coordinator is a report: status updates and questions,
		// even ones naming a commit, are not.
		const reports = verifier
			? this.board.entries.filter((e) => e.from === verifier && e.kind === "result" && e.to.includes("coordinator"))
			: [];
		const workers = this.plan.members.filter((m) => m.role === "worker").map((m) => m.id);
		if (this.noGit) {
			// No commits to go by: each worker needs files in its folder, and the verifier a sign-off made
			// with those files, as they are now, in its own folder. Who handed off to whom does not matter:
			// the sign-off covers what the run delivers.
			for (const w of workers)
				if (!hasFiles(this.folderOf(w))) unmet.push({ text: `@${w}'s folder is empty.`, who: [w] });
			const gap =
				verifier && workers.some((w) => hasFiles(this.folderOf(w))) ? this.coverageGap(verifier, reports) : undefined;
			if (gap) unmet.push(gap);
		} else if (this.commit && this.plan.members.some((m) => m.role === "worker" && m.workspace.kind === "worktree")) {
			const head = await git(this.root, "rev-parse", this.branch).catch(() => this.commit);
			if (head === this.commit) {
				unmet.push({ text: `No member has landed a commit on \`${this.branch}\` yet.`, who: workers });
			} else if (verifier && head) {
				const gap = await this.signOffGap(verifier, reports, head);
				if (gap) unmet.push({ text: gap, who: [verifier] });
			}
		} else if (verifier && !reports.length) {
			unmet.push({
				text: `@${verifier} has not signed off yet (a post to @coordinator with kind result).`,
				who: [verifier],
			});
		}
		return unmet;
	}

	/**
	 * Coordinator reports the goal met: end the run. While the work is not done it is refused with
	 * the keep-going section: in a timed run before the time warning, and in any run while the finish
	 * check finds something missing (finishCheck). A blocker overrides both, and goes on the board and
	 * into results.json. Once the final round of a timed run has begun, a finish is always accepted.
	 * Only one finish is accepted: a second call, in the same turn or later, is refused.
	 */
	async finish(summary: string, blocker?: string): Promise<RunResults | FinishRefusal> {
		if (this.finishing || this.ended)
			return { refused: "swarm_finish was already called and the run is ending. Do not call it again." };
		this.finishing = true;
		const reason = blocker?.trim();
		const left = this.timeLeftMs();
		const early = left !== undefined && !this.ending && left > this.opts.policy.warnMinutes * 60_000;
		const gaps = this.ending ? [] : await this.finishGaps(this.opts.finishGraceMs ?? 10_000);
		const unmet = gaps.map((g) => g.text);
		// The run may have been stopped while the check waited for turns to settle.
		if (this.ended) return { refused: "The run ended while swarm_finish was checking it. Do not call it again." };
		const keep = () =>
			section(this.prompts, "keep-going", this.runVars(left === undefined ? undefined : left / 60_000)) ??
			"Keep improving the weakest results.";
		const blockerHint =
			"Only if a real blocker stops all useful work, call swarm_finish again with blocker set to the reason.";
		if (!reason && (early || unmet.length)) {
			this.finishing = false;
			if (early) {
				// The same early refusal twice in one turn ends it, as below: the time warning wakes it.
				const again = this.lastRefusal?.turn === this.coordinatorTurn && this.lastRefusal.unmet === "early";
				this.lastRefusal = { turn: this.coordinatorTurn, unmet: "early" };
				return {
					...(again ? { endTurn: true } : {}),
					refused: [
						`swarm_finish refused${again ? " again; your turn ends here" : ""}: about ${minutesOf(left)} of the run's ${this.opts.policy.timeLimitMinutes} minutes remain, and it is accepted only in the last ${this.opts.policy.warnMinutes}.`,
						keep(),
						blockerHint,
					].join("\n\n"),
				};
			}
			const key = unmet.join(" ");
			// Refused again with nothing new from members (no post, nothing landed): count it. A refusal
			// while members work does not count, since their turns are progress.
			const busy = unmet.some((u) => u.includes("still working"));
			const progress = await this.progress();
			// Once everyone has stopped, checkStuck takes it from here (a refusal while members work is
			// left to wakeWhenIdle).
			this.stuck = busy ? undefined : { progress, gaps };
			this.refusals = {
				progress,
				count: busy ? 0 : this.refusals.progress === progress ? this.refusals.count + 1 : 1,
			};
			const why =
				this.cannotGoOn() ??
				(this.refusals.count >= REFUSALS_WITHOUT_PROGRESS
					? `swarm_finish was refused ${this.refusals.count} times in a row, and no member posted or landed anything in between`
					: undefined);
			if (why) return { refused: stuckNote(await this.endStuck(why)), endTurn: true };
			if (this.lastRefusal?.turn === this.coordinatorTurn && this.lastRefusal.unmet === key) {
				return {
					refused: `swarm_finish refused again, and nothing has changed: ${key} Your turn ends here. Members' posts to you will wake you; finish once they have landed and the verifier has reported. ${blockerHint}`,
					endTurn: true,
				};
			}
			this.lastRefusal = { turn: this.coordinatorTurn, unmet: key };
			// Members still working may end their turns without posting to the coordinator: wake it then.
			if (unmet.some((u) => u.includes("still working"))) this.wakeWhenIdle = true;
			return {
				refused: [
					"swarm_finish refused: the work is not done yet.",
					unmet.map((u) => `- ${u}`).join("\n"),
					keep(),
					"Ask the members on the board for what is missing, then end your turn: their posts wake you. Do not claim in the summary that work was done or verified unless it was.",
					blockerHint,
				].join("\n\n"),
			};
		}
		if (reason && (early || unmet.length)) {
			this.earlyFinish = {
				...(early ? { minutesLeft: Math.round((left / 60_000) * 10) / 10 } : {}),
				...(unmet.length ? { unmet } : {}),
				blocker: reason,
			};
			this.board.postSync("system", {
				kind: "system",
				to: [],
				text: early
					? `@coordinator finished early, with about ${minutesOf(left)} minutes left, for a blocker: ${reason}`
					: `@coordinator finished early, before the work was done (${unmet.join(" ")}), for a blocker: ${reason}`,
			});
		}
		this.board.postSync("coordinator", { kind: "result", text: summary });
		return this.shutdown("done", summary);
	}

	async stop(summary?: string): Promise<RunResults> {
		return this.shutdown("stopped", summary);
	}

	/** Ends the run once: every caller shares the same shutdown and gets the same results. */
	private shutdown(outcome: RunResults["outcome"], summary?: string): Promise<RunResults> {
		this.ended ??= this.doShutdown(outcome, summary);
		return this.ended;
	}

	private async doShutdown(outcome: RunResults["outcome"], summary?: string): Promise<RunResults> {
		clearInterval(this.monitorTimer);
		this.queue = [];
		const ms = [...this.members.values()];
		for (const m of ms) m.stopping = true;
		// A finish lets members' turns in progress end first (a commit half done is not cut off), for a
		// short grace period; /swarm stop and the time limit stop them now.
		const grace = outcome === "done" ? (this.opts.finishGraceMs ?? 10_000) : 0;
		const working = ms.filter((m) => m.turnActive);
		if (grace > 0 && working.length) {
			this.board.postSync("system", {
				kind: "system",
				to: [],
				text: `Finishing: waiting up to ${Math.round(grace / 1000)}s for ${working.map((m) => `@${m.plan.id}`).join(", ")} to end ${working.length === 1 ? "its turn" : "their turns"}.`,
			});
			const end = Date.now() + grace;
			while (Date.now() < end && ms.some((m) => m.turnActive)) await new Promise((r) => setTimeout(r, 100));
		}
		await Promise.allSettled(ms.map(async (m) => (m.turnActive ? m.child?.abort() : undefined)));
		await Promise.allSettled(ms.map((m) => m.child?.stop(3000)));
		for (const m of ms) {
			m.state = "stopped";
			m.activity = outcome === "done" ? "done" : "stopped";
		}
		await this.server.close();
		const trees = ms.flatMap((m) => (m.worktree ? [m.worktree] : []));
		const cleaned = trees.length ? await cleanupWorktrees(this.root, trees) : { removed: [], kept: [] };
		if (this.commit) this.branchHead = await git(this.root, "rev-parse", this.branch).catch(() => undefined);
		const moved = await this.checkCheckout();
		// Every end of a run collects: the folders hold the run's work, whoever ended it.
		// A failed copy must not keep the run from ending: it is reported instead.
		if (this.noGit) {
			try {
				this.output = this.collectOutputs();
			} catch (err) {
				const dir = join(this.opts.cwd, "swarm-output", this.runId);
				this.output = { dir, copied: [], skipped: [], error: (err as Error).message };
			}
		}
		this.phase = outcome === "done" ? "done" : "stopped";
		this.stall = undefined;
		const out = this.output;
		const trail = out
			? `${out.copied.length} files collected in ${out.dir}${out.skipped.length ? `; kept the existing ${out.skipped.join(", ")} (not overwritten)` : ""}${out.error ? `; collecting failed: ${out.error}` : ""}`
			: `worktrees removed ${cleaned.removed.length}${cleaned.kept.length ? `, kept ${cleaned.kept.map((k) => `${k.worktree.member} (${k.reason})`).join(", ")}` : ""}`;
		this.board.postSync("system", {
			kind: "system",
			text: `${outcome === "done" ? "done" : "stopped"} · $${this.spent().toFixed(3)} · ${trail}`,
		});
		if (moved) this.board.postSync("system", { kind: "system", text: moved });
		const results = this.writeResults(outcome, summary, cleaned);
		// Ended with the coordinator idle: its usage is final now. Mid-turn (swarm_finish, or a stop
		// while it works), that turn still counts until it settles.
		if (!this.coordinatorBusy) this.coordinatorFinal = this.coordinator();
		this.emit();
		return results;
	}

	/**
	 * Compare the user's checkout with how the run found it. Returns a warning for the board when
	 * it changed, or undefined. Members' git is pinned to their own worktrees, so a change here comes
	 * from a command the guardrail could not see, from the coordinator (the user's own session) or
	 * from the user.
	 */
	private async checkCheckout(): Promise<string | undefined> {
		const c = this.checkout;
		if (!c) return undefined;
		const after = await checkoutState(c.root, `refs/heads/swarm/${this.runId}/`).catch(() => undefined);
		if (!after) return undefined;
		c.after = after;
		c.changes = checkoutChanges(c.before, after);
		if (!c.changes.length) return undefined;
		const back = c.before.branch ? `git switch ${c.before.branch}` : `git switch --detach ${c.before.head ?? "HEAD"}`;
		return `⚠ Your checkout at ${c.root} changed during the run: ${c.changes.join("; ")}. Check it with git status before you merge (${back} returns HEAD to where it was).`;
	}

	private writeMembers(): void {
		this.board.writeJson(
			"members.json",
			[...this.members.values()].map((m) => ({
				id: m.plan.id,
				role: m.plan.role,
				state: m.state,
				cwd: m.cwd,
				branch: m.worktree?.branch,
				sessionDir: m.sessionDir,
				usage: m.usage,
				wakes: m.wakes,
				turns: m.turns,
				toolErrors: m.toolErrors,
			})),
		);
	}

	private writeResults(
		outcome: RunResults["outcome"],
		summary?: string,
		cleaned: { removed: Worktree[]; kept: { worktree: Worktree; reason: string }[] } = { removed: [], kept: [] },
	): RunResults {
		const end = this.clock();
		const model = this.plan.model;
		const members: RunResults["members"] = {};
		for (const m of this.members.values()) {
			members[m.plan.id] = {
				...m.usage,
				wakes: m.wakes,
				turns: m.turns,
				toolErrors: m.toolErrors,
				posts: m.posts,
				reads: m.reads,
			};
		}
		const silent = [...this.members.values()].filter((m) => m.posts === 0).map((m) => m.plan.id);
		members.coordinator = {
			...this.coordinator(),
			wakes: 0,
			turns: 0,
			toolErrors: 0,
			posts: this.coordinatorPosts,
			reads: 0,
		};
		const results: RunResults = {
			runId: this.runId,
			swarm: this.plan.id,
			goal: this.plan.goal,
			model: fullModelId(model),
			provider: model.provider,
			...(model.pin ? { pin: model.pin } : {}),
			outcome,
			...(summary ? { summary } : {}),
			...(this.stuckDetails ? { cannotGoOn: this.stuckDetails } : {}),
			startedAt: new Date(this.startedAt).toISOString(),
			endedAt: new Date(end).toISOString(),
			wallMs: end - this.startedAt,
			...(this.commit ? { commit: this.commit } : {}),
			policy: this.opts.policy,
			members,
			totals: totals(Object.values(members).map((u) => ({ usage: u }) as unknown as MemberView)),
			posts: this.board.entries.length,
			silent,
			branch: { name: this.branch, ...(this.branchHead ? { commit: this.branchHead } : {}) },
			prompts: { sources: this.prompts.sources, hash: this.prompts.hash },
			stalls: this.stalls,
			...(this.output ? { output: this.output } : {}),
			...(this.earlyFinish ? { earlyFinish: this.earlyFinish } : {}),
			...(this.checkout ? { checkout: this.checkout } : {}),
			worktrees: {
				removed: cleaned.removed.map((w) => w.path),
				kept: cleaned.kept.map((k) => ({ path: k.worktree.path, reason: k.reason })),
			},
		};
		this.results = results;
		this.board.writeJson("results.json", results);
		this.writeMembers();
		return results;
	}
}
