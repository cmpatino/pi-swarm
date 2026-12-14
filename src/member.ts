// The extension each swarm member's Pi child loads (`pi --mode rpc -e src/member.ts`).
// It gives the member three board tools, all served by the controller over a Unix socket:
// post_message, read_board and swarm_wait (a terminating call that parks the member).
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { BoardClient } from "./board/socket.ts";
import type { BoardPage } from "./board/store.ts";
import { folderFiles } from "./controller/folders.ts";
import { bashRefusal } from "./guard.ts";
import { inside, landsAt, toolPath } from "./paths.ts";
import type { BoardTool, SwarmPrompts, ToolText } from "./prompts.ts";
import type { BoardEntry } from "./types.ts";

export { landsAt, toolPath };

export const ENV = {
	socket: "PI_SWARM_SOCKET",
	member: "PI_SWARM_MEMBER",
	/** JSON file of SWARM.md tool texts, written by the controller. */
	tools: "PI_SWARM_TOOLS",
	/** The member's private scratch folder, the one place besides its workspace it may write. */
	scratch: "PI_SWARM_SCRATCH",
	/** The run's branch namespace (`swarm/<run-id>/`), for a member with a worktree of its own. */
	refs: "PI_SWARM_REFS",
	/** The member's own branch (unset for a read-only member, whose checkout stays detached). */
	own: "PI_SWARM_OWN_BRANCH",
	/** The run's team branch. */
	team: "PI_SWARM_TEAM_BRANCH",
	/** Every member's own branch, space-separated: only its owner may move it. */
	branches: "PI_SWARM_BRANCHES",
	/** "1" for a verifier in a git repository: report with each post where its last command ran. */
	reportHead: "PI_SWARM_REPORT_HEAD",
	/** "1" for a verifier outside git: report with each post its folder before and after its last command. */
	reportFolder: "PI_SWARM_REPORT_FOLDER",
} as const;

/** A tool's description, snippet and guidelines: SWARM.md's text over the built-in one. */
export function toolText(tools: SwarmPrompts["tools"], name: BoardTool, base: ToolText): ToolText {
	const t = tools[name];
	return {
		description: t?.description ?? base.description,
		snippet: t?.snippet ?? base.snippet,
		guidelines: t?.guidelines ?? base.guidelines,
	};
}

function readTools(): SwarmPrompts["tools"] {
	const file = process.env[ENV.tools];
	if (!file) return {};
	try {
		return JSON.parse(readFileSync(file, "utf8"));
	} catch {
		return {};
	}
}

export const formatEntry = (e: BoardEntry): string => {
	const to = e.to.length ? ` → ${e.to.map((t) => `@${t}`).join(", ")}` : "";
	const ref = e.ref ? ` (re #${e.ref})` : "";
	return `#${e.seq} @${e.from}${to} [${e.kind}]${ref}\n${e.text}`;
};

/** post_message's result. SWARM.md's board section tells members a post counts only with this text. */
export const postedText = (e: BoardEntry): string =>
	`Posted #${e.seq}${e.to.length ? ` to ${e.to.map((t) => `@${t}`).join(", ")}` : ""}.`;

export const formatPage = (page: BoardPage): string =>
	page.entries.length ? page.entries.map(formatEntry).join("\n\n") : `No posts after #${page.last}.`;

const text = (t: string) => [{ type: "text" as const, text: t }];
const withNote = (t: string, note?: string) => (note ? `${t}\n\n${note}` : t);

/**
 * Why a member's write or edit to `path` is refused, or undefined when it is allowed: members
 * change files only in their own workspace (cwd: a worktree, its own folder, or the checkout a
 * shared member works in) and in its private scratch folder. The check follows Pi's own path
 * rules and symbolic links, so a link inside the workspace cannot point a write elsewhere, and
 * refuses files with other hard links, which an in-place write would change too. A brief that
 * names an absolute path into the user's checkout would otherwise send a worker's writes there.
 *
 * Best-effort: this stops accidental writes outside a member's folder through write and edit.
 * bash has its own check (guard.ts), which reads commands rather than confining them, and a path
 * changed between this check and the write is not caught. It is a guardrail against model
 * mistakes, not a sandbox.
 */
export function outsideWorkspace(path: string, cwd: string, scratch?: string): string | undefined {
	const target = landsAt(toolPath(path, cwd));
	const roots = [cwd, ...(scratch ? [scratch] : [])].map((r) => landsAt(r) ?? r);
	if (target && roots.some((r) => inside(r, target))) {
		const st = lstatSync(target, { throwIfNoEntry: false });
		if (st?.isFile() && st.nlink > 1)
			return `${path} has other hard links, so writing it would change files outside your workspace too. Write a new file instead.`;
		return undefined;
	}
	const where = scratch ? `your workspace (${cwd}) or your scratch folder (${scratch})` : `your workspace (${cwd})`;
	return `${path} is outside ${where}${target ? "" : ", or goes through a broken symbolic link"}. Write only there, and name files by their path relative to your workspace.`;
}

export default function memberExtension(pi: ExtensionAPI): void {
	const socket = process.env[ENV.socket];
	const member = process.env[ENV.member];
	if (!socket || !member) return;
	const board = new BoardClient(socket, member);
	pi.on("session_shutdown", () => board.close());
	// Outside git, the verifier reports with each post its folder just before its last bash command
	// started and just after it ended (`ran`): a sign-off counts only for workers' files that were in
	// its folder, unchanged, the whole time that command ran, so a copy made by the command itself
	// (`run checks && cp ../worker-1/app.py .`) is not credited as tested.
	const byFolder = process.env[ENV.reportFolder] === "1";
	const snapshots = new Map<string, Record<string, string>>();
	let ran: { before: Record<string, string>; after: Record<string, string> } | undefined;
	const snapshot = () => Object.fromEntries(folderFiles(process.cwd()));
	pi.on("tool_call", (event) => {
		const env = process.env;
		if (event.toolName === "bash") {
			const command = (event.input as { command?: unknown }).command;
			if (typeof command !== "string") return;
			const why = bashRefusal(command, {
				cwd: process.cwd(),
				scratch: env[ENV.scratch],
				refs: env[ENV.refs] || undefined,
				own: env[ENV.own] || undefined,
				team: env[ENV.team] || undefined,
				branches: env[ENV.branches]?.split(" ").filter(Boolean),
			});
			if (why) return { block: true, reason: why };
			if (byFolder) snapshots.set(event.toolCallId, snapshot());
			return undefined;
		}
		if (event.toolName !== "write" && event.toolName !== "edit") return;
		const path = (event.input as { path?: unknown }).path;
		const why = typeof path === "string" ? outsideWorkspace(path, process.cwd(), env[ENV.scratch]) : undefined;
		return why ? { block: true, reason: why } : undefined;
	});
	// The verifier, in any git workspace (a detached checkout of its own, a worktree on its own
	// branch, or the shared checkout), reports with each post the commit its checkout was at when its
	// last bash command ended. The controller credits a sign-off only to that commit, and only if the
	// checkout is still there: a checkout moved after the tests ran (a wake, or swarm_wait handing
	// over posts) was not tested.
	let tested: string | undefined;
	const follows = process.env[ENV.reportHead] === "1" || byFolder;
	if (follows)
		pi.on("tool_result", (event) => {
			if (event.toolName !== "bash") return;
			if (byFolder) {
				const before = snapshots.get(event.toolCallId);
				snapshots.delete(event.toolCallId);
				ran = before ? { before, after: snapshot() } : undefined;
				return;
			}
			try {
				tested = execFileSync("git", ["rev-parse", "--verify", "-q", "HEAD^{commit}"], {
					cwd: process.cwd(),
					encoding: "utf8",
					stdio: ["ignore", "pipe", "ignore"],
				}).trim();
			} catch {
				tested = undefined;
			}
		});
	const tools = readTools();
	const texts = (name: BoardTool, base: ToolText) => {
		const t = toolText(tools, name, base);
		return { description: t.description, promptSnippet: t.snippet, promptGuidelines: t.guidelines };
	};

	pi.registerTool({
		name: "post_message",
		label: "Post to board",
		...texts("post_message", {
			description:
				"Post a message to the swarm board. Mention members with @name in the text or list them in `to`; each mentioned member is woken to read it.",
			snippet: "Post a brief, result or question to the swarm board",
			guidelines: [
				"Use post_message to hand off work: say what you did, the branch and commit, and @mention who should act next.",
			],
		}),
		parameters: Type.Object({
			text: Type.String({ description: "The message. @mention members who should act on it." }),
			to: Type.Optional(Type.Array(Type.String(), { description: "Member ids to address, e.g. verifier" })),
			kind: Type.Optional(
				Type.Union([Type.Literal("message"), Type.Literal("result")], { description: "result for finished work" }),
			),
			ref: Type.Optional(Type.Number({ description: "Post number this replies to" })),
		}),
		// One at a time with the member's other calls: a bash command in the same batch has ended
		// (and `tested` says where) before the post is made.
		executionMode: "sequential",
		async execute(_id, params) {
			const { entry, note } = await board.request<{ entry: BoardEntry; note?: string }>({
				op: "post",
				draft: params,
				...(follows && tested ? { tested } : {}),
				...(byFolder && ran ? { ran } : {}),
			});
			return { content: text(withNote(postedText(entry), note)), details: { seq: entry.seq } };
		},
	});

	pi.registerTool({
		name: "read_board",
		label: "Read board",
		...texts("read_board", {
			description: "Read swarm board posts after a post number. Without `after`, reads from your last-read post.",
			snippet: "Read new posts on the swarm board",
			guidelines: ["Use read_board when you are woken, before acting on a mention."],
		}),
		parameters: Type.Object({
			after: Type.Optional(Type.Number({ description: "Read posts after this number" })),
			limit: Type.Optional(Type.Number({ description: "At most this many posts (default 50)" })),
		}),
		async execute(_id, params) {
			const { page, note } = await board.request<{ page: BoardPage; note?: string }>({
				op: "read",
				since: params.after,
				limit: params.limit,
			});
			return { content: text(withNote(formatPage(page), note)), details: { last: page.last } };
		},
	});

	pi.registerTool({
		name: "swarm_wait",
		label: "Wait for mentions",
		...texts("swarm_wait", {
			description:
				"Park until another member mentions you. Call swarm_wait alone, as your final tool call, when you have nothing left to do.",
			snippet: "Park until you are mentioned on the swarm board",
			guidelines: [
				"End every turn with swarm_wait as the only tool call once your work is posted; you will be woken when someone mentions you.",
			],
		}),
		parameters: Type.Object({
			reason: Type.Optional(Type.String({ description: "What you are waiting for" })),
		}),
		// Handing over posts may move a read-only member's checkout: never while another call of the
		// same batch runs in it. A sequential tool makes Pi run its whole batch one call at a time.
		executionMode: "sequential",
		async execute(_id, params) {
			const reply = await board.request<{ parked: boolean; unread: BoardEntry[]; note?: string }>({
				op: "park",
				reason: params.reason,
			});
			if (!reply.parked) {
				// A mention landed while we were finishing: hand it over instead of parking.
				return {
					content: text(
						withNote(
							`New posts for you, so you are not parked:\n\n${reply.unread.map(formatEntry).join("\n\n")}`,
							reply.note,
						),
					),
					details: { parked: false },
				};
			}
			return { content: text("Parked. You will be woken when mentioned."), details: { parked: true }, terminate: true };
		},
	});
}
