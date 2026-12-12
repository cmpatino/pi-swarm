// The extension each swarm member's Pi child loads (`pi --mode rpc -e src/member.ts`).
// It gives the member three board tools, all served by the controller over a Unix socket:
// post_message, read_board and swarm_wait (a terminating call that parks the member).
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { BoardClient } from "./board/socket.ts";
import type { BoardPage } from "./board/store.ts";
import type { BoardTool, SwarmPrompts, ToolText } from "./prompts.ts";
import type { BoardEntry } from "./types.ts";

export const ENV = {
	socket: "PI_SWARM_SOCKET",
	member: "PI_SWARM_MEMBER",
	/** JSON file of SWARM.md tool texts, written by the controller. */
	tools: "PI_SWARM_TOOLS",
	/** The member's private scratch folder, the one place besides its workspace it may write. */
	scratch: "PI_SWARM_SCRATCH",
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

const inside = (dir: string, abs: string) => {
	const rel = relative(dir, abs);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/**
 * The absolute path Pi's write and edit tools act on (their resolveToCwd, which the package does
 * not export): Unicode spaces become plain ones, a leading @ is dropped, ~ is the home folder, and
 * file:// URLs are paths.
 */
export function toolPath(path: string, cwd: string): string {
	let p = path.replace(UNICODE_SPACES, " ");
	if (p.startsWith("@")) p = p.slice(1);
	if (p === "~") p = homedir();
	else if (p.startsWith("~/")) p = join(homedir(), p.slice(2));
	else if (/^file:\/\//.test(p)) p = fileURLToPath(p);
	return resolve(cwd, p);
}

/**
 * Where a write to `abs` lands on disk: the real path of its deepest existing ancestor, with the
 * rest appended. Undefined when the path or an ancestor is a dangling symbolic link, whose target
 * the write would create wherever it points.
 */
export function landsAt(abs: string): string | undefined {
	const rest: string[] = [];
	let cur = abs;
	for (;;) {
		try {
			return join(realpathSync(cur), ...rest.reverse());
		} catch {
			if (lstatSync(cur, { throwIfNoEntry: false })) return undefined;
			const up = dirname(cur);
			if (up === cur) return undefined;
			rest.push(basename(cur));
			cur = up;
		}
	}
}

/**
 * Why a member's write or edit to `path` is refused, or undefined when it is allowed: members
 * change files only in their own workspace (cwd: a worktree, its own folder, or the checkout a
 * shared member works in) and in its private scratch folder. The check follows Pi's own path
 * rules and symbolic links, so a link inside the workspace cannot point a write elsewhere, and
 * refuses files with other hard links, which an in-place write would change too. A brief that
 * names an absolute path into the user's checkout would otherwise send a worker's writes there.
 *
 * Best-effort: this stops accidental writes outside a member's folder through write and edit.
 * bash is not confined, and a path changed between this check and the write is not caught. It
 * is a guardrail against model mistakes, not a sandbox.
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
	pi.on("tool_call", (event) => {
		if (event.toolName !== "write" && event.toolName !== "edit") return;
		const path = (event.input as { path?: unknown }).path;
		const why = typeof path === "string" ? outsideWorkspace(path, process.cwd(), process.env[ENV.scratch]) : undefined;
		return why ? { block: true, reason: why } : undefined;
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
		async execute(_id, params) {
			const { entry } = await board.request<{ entry: BoardEntry }>({ op: "post", draft: params });
			return { content: text(postedText(entry)), details: { seq: entry.seq } };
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
			const { page } = await board.request<{ page: BoardPage }>({
				op: "read",
				since: params.after,
				limit: params.limit,
			});
			return { content: text(formatPage(page)), details: { last: page.last } };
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
		async execute(_id, params) {
			const reply = await board.request<{ parked: boolean; unread: BoardEntry[] }>({
				op: "park",
				reason: params.reason,
			});
			if (!reply.parked) {
				// A mention landed while we were finishing: hand it over instead of parking.
				return {
					content: text(`New posts for you, so you are not parked:\n\n${reply.unread.map(formatEntry).join("\n\n")}`),
					details: { parked: false },
				};
			}
			return { content: text("Parked. You will be woken when mentioned."), details: { parked: true }, terminate: true };
		},
	});
}
