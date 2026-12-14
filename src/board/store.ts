// The local board. The controller is its only writer: it appends to board.jsonl and keeps
// plan.json, members.json and results.json beside it. Members reach it through the socket server.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BoardRules } from "../policy.ts";
import type { BoardEntry, MemberId, PostKind } from "../types.ts";
import { parseMentions } from "./mentions.ts";

export interface BoardDraft {
	to?: MemberId[];
	kind?: PostKind;
	text: string;
	ref?: number;
}

export interface BoardPage {
	entries: BoardEntry[];
	last: number;
}

export interface BoardStatus {
	posts: number;
	cursors: Record<MemberId, number>;
	unread: Record<MemberId, number[]>;
}

/** The board's storage seam: a hosted board can replace the local one later. */
export interface BoardBackend {
	post(author: BoardEntry["from"], message: BoardDraft): Promise<BoardEntry>;
	read(since: number, reader?: MemberId): Promise<BoardPage>;
	status(): Promise<BoardStatus>;
	subscribe(wake: (entry: BoardEntry) => void): () => void;
}

export class LocalBoard implements BoardBackend {
	readonly entries: BoardEntry[] = [];
	readonly cursors = new Map<MemberId, number>();
	private listeners = new Set<(e: BoardEntry) => void>();
	readonly file: string;

	constructor(
		readonly dir: string,
		readonly roster: MemberId[],
		private clock: () => number = Date.now,
		readonly rules: BoardRules = { wake: ["mention"] },
	) {
		mkdirSync(dir, { recursive: true });
		this.file = join(dir, "board.jsonl");
		if (existsSync(this.file)) {
			for (const line of readFileSync(this.file, "utf8").split("\n")) {
				if (line.trim()) this.entries.push(JSON.parse(line) as BoardEntry);
			}
		}
		for (const id of roster) this.cursors.set(id, 0);
	}

	get last(): number {
		return this.entries.at(-1)?.seq ?? 0;
	}

	/** Mentioned roster members: explicit recipients plus @names in the text, minus the author. */
	recipients(entry: Pick<BoardEntry, "from" | "to" | "text">): MemberId[] {
		const ids = [...entry.to, ...parseMentions(entry.text, this.roster)];
		return [...new Set(ids)].filter((id) => id !== entry.from && this.roster.includes(id));
	}

	/** Members a post wakes: its recipients, plus its thread or every member under the wake rules. */
	wakeesFor(entry: Pick<BoardEntry, "from" | "to" | "ref">): MemberId[] {
		const ids = new Set(entry.to);
		if (this.rules.wake.includes("channel")) for (const id of this.roster) ids.add(id);
		if (this.rules.wake.includes("thread") && entry.ref) {
			const root = this.threadRoot(entry.ref);
			for (const e of this.entries) if (this.threadRoot(e.seq) === root) ids.add(e.from);
		}
		ids.delete(entry.from);
		return [...ids].filter((id) => this.roster.includes(id) && (id !== "monitor" || entry.to.includes(id)));
	}

	/** The first post of the thread `seq` belongs to, following `ref` links up (a reply to a reply included). */
	threadRoot(seq: number): number {
		const seen = new Set<number>();
		let cur = seq;
		for (;;) {
			const ref = this.entries.find((e) => e.seq === cur)?.ref;
			if (!ref || seen.has(ref)) return cur;
			seen.add(cur);
			cur = ref;
		}
	}

	/**
	 * The board rules for a member's own post, as an error the member can act on. The controller's
	 * posts (briefs, alerts) are not checked.
	 */
	checkRules(author: MemberId, text: string): void {
		const { maxLen, minPostGapS, maxPosts } = this.rules;
		const len = text.trim().length;
		if (maxLen && len > maxLen)
			throw new Error(
				`Post not sent: it is ${len} characters and the board allows ${maxLen}. Shorten it and post again.`,
			);
		const mine = this.entries.filter((e) => e.from === author && e.kind !== "brief");
		if (maxPosts && mine.length >= maxPosts)
			throw new Error(
				`Post not sent: you have used all ${maxPosts} of your posts in this run. Keep working without posting.`,
			);
		const last = mine.at(-1);
		if (minPostGapS && last) {
			const wait = Math.ceil(minPostGapS - (this.clock() - last.ts) / 1000);
			if (wait > 0)
				throw new Error(`Post not sent: wait ${wait}s; the board allows one post every ${minPostGapS}s per member.`);
		}
	}

	/** How many more posts `author` may make in this run under board.maxPosts (Infinity without it). */
	postsLeft(author: MemberId): number {
		const { maxPosts } = this.rules;
		if (!maxPosts) return Number.POSITIVE_INFINITY;
		return Math.max(0, maxPosts - this.entries.filter((e) => e.from === author && e.kind !== "brief").length);
	}

	postSync(author: BoardEntry["from"], draft: BoardDraft): BoardEntry {
		const text = draft.text.trim();
		if (!text) throw new Error("post_message needs some text");
		const to = (draft.to ?? []).map((t) => t.replace(/^@/, ""));
		const unknown = to.filter((t) => !this.roster.includes(t));
		if (unknown.length) throw new Error(`Unknown member ${unknown.map((u) => `@${u}`).join(", ")}`);
		const entry: BoardEntry = {
			seq: this.last + 1,
			ts: this.clock(),
			from: author,
			to,
			kind: draft.kind ?? "message",
			text,
			...(draft.ref ? { ref: draft.ref } : {}),
		};
		entry.to = this.recipients(entry);
		const wake = this.wakeesFor(entry);
		if (wake.length !== entry.to.length) entry.wake = wake;
		appendFileSync(this.file, `${JSON.stringify(entry)}\n`);
		this.entries.push(entry);
		// Posting does not advance the author's read cursor: a mention that arrived after its last
		// read must stay unread until it is read or delivered.
		for (const l of this.listeners) l(entry);
		return entry;
	}

	async post(author: BoardEntry["from"], draft: BoardDraft): Promise<BoardEntry> {
		return this.postSync(author, draft);
	}

	readSync(since: number, reader?: MemberId, limit = 50): BoardPage {
		const entries = this.entries.filter((e) => e.seq > since).slice(0, limit);
		const last = entries.at(-1)?.seq ?? since;
		if (reader) this.markRead(reader, last);
		return { entries, last };
	}

	async read(since: number, reader?: MemberId): Promise<BoardPage> {
		return this.readSync(since, reader);
	}

	markRead(member: MemberId, seq: number): void {
		this.cursors.set(member, Math.max(this.cursors.get(member) ?? 0, seq));
	}

	/** Posts addressed to `member` after its read cursor. */
	unreadFor(member: MemberId): number[] {
		const cursor = this.cursors.get(member) ?? 0;
		return this.entries.filter((e) => e.seq > cursor && (e.wake ?? e.to).includes(member)).map((e) => e.seq);
	}

	async status(): Promise<BoardStatus> {
		return {
			posts: this.entries.length,
			cursors: Object.fromEntries(this.cursors),
			unread: Object.fromEntries(this.roster.map((id) => [id, this.unreadFor(id)])),
		};
	}

	subscribe(wake: (entry: BoardEntry) => void): () => void {
		this.listeners.add(wake);
		return () => this.listeners.delete(wake);
	}

	writeJson(name: "plan.json" | "members.json" | "results.json", data: unknown): void {
		writeFileSync(join(this.dir, name), `${JSON.stringify(data, null, "\t")}\n`);
	}
}
