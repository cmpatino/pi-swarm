// Members talk to the controller's board over a Unix socket, one JSON object per line.
// The socket lives in a private temp dir (mode 0700), since only this user's processes should post.
import { mkdtempSync, rmSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BoardEntry, MemberId } from "../types.ts";
import type { BoardDraft, BoardPage } from "./store.ts";

export type BoardRequest =
	/**
	 * `tested`: the commit the member's checkout was at when its last bash command ended (none: no
	 * command yet), so a sign-off counts only for a commit that was there while something ran.
	 */
	| {
			op: "post";
			draft: BoardDraft;
			tested?: string;
			/**
			 * Without git: the member's folder (file fingerprints by path, see folderFiles) just before
			 * its last bash command started and just after it ended, so a sign-off counts only for files
			 * that were there, unchanged, the whole time the command ran.
			 */
			ran?: { before: Record<string, string>; after: Record<string, string> };
	  }
	| { op: "read"; since?: number; limit?: number }
	| { op: "park"; reason?: string };

/** A reply; `note` is a line from the controller for the member (where its checkout is, say). */
export type BoardReply = ({ entry: BoardEntry } | { page: BoardPage } | { parked: boolean; unread: BoardEntry[] }) & {
	note?: string;
};

export type BoardHandler = (member: MemberId, req: BoardRequest) => Promise<BoardReply> | BoardReply;

interface Wire {
	id: number;
	member: MemberId;
	req: BoardRequest;
}

export class BoardServer {
	private server: Server | undefined;
	private dir: string | undefined;
	private sockets = new Set<Socket>();
	path = "";

	constructor(private handler: BoardHandler) {}

	async listen(): Promise<string> {
		this.dir = mkdtempSync(join(tmpdir(), "pi-swarm-"));
		this.path = join(this.dir, "board.sock");
		this.server = createServer((sock) => this.accept(sock));
		await new Promise<void>((res, rej) => {
			this.server?.once("error", rej);
			this.server?.listen(this.path, () => res());
		});
		return this.path;
	}

	private accept(sock: Socket): void {
		this.sockets.add(sock);
		sock.on("close", () => this.sockets.delete(sock));
		sock.on("error", () => {});
		let buf = "";
		sock.setEncoding("utf8");
		sock.on("data", (chunk: string) => {
			buf += chunk;
			for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
				const line = buf.slice(0, i);
				buf = buf.slice(i + 1);
				if (line.trim()) void this.answer(sock, line);
			}
		});
	}

	private async answer(sock: Socket, line: string): Promise<void> {
		let id = 0;
		try {
			const wire = JSON.parse(line) as Wire;
			id = wire.id;
			const result = await this.handler(wire.member, wire.req);
			sock.write(`${JSON.stringify({ id, ok: true, result })}\n`);
		} catch (err) {
			sock.write(`${JSON.stringify({ id, ok: false, error: err instanceof Error ? err.message : String(err) })}\n`);
		}
	}

	async close(): Promise<void> {
		for (const s of this.sockets) s.destroy();
		await new Promise<void>((res) => (this.server ? this.server.close(() => res()) : res()));
		this.server = undefined;
		if (this.dir) rmSync(this.dir, { recursive: true, force: true });
	}
}

/** The member side: one connection, requests matched to replies by id. */
export class BoardClient {
	private sock: Socket | undefined;
	private seq = 0;
	private pending = new Map<number, { res: (v: unknown) => void; rej: (e: Error) => void }>();

	constructor(
		private path: string,
		readonly member: MemberId,
	) {}

	private connect(): Promise<Socket> {
		if (this.sock && !this.sock.destroyed) return Promise.resolve(this.sock);
		return new Promise((res, rej) => {
			const sock = createConnection(this.path);
			let buf = "";
			sock.setEncoding("utf8");
			sock.once("connect", () => {
				this.sock = sock;
				res(sock);
			});
			sock.on("error", (err) => {
				rej(err);
				for (const p of this.pending.values()) p.rej(err);
				this.pending.clear();
			});
			sock.on("close", () => {
				for (const p of this.pending.values()) p.rej(new Error("The swarm board closed"));
				this.pending.clear();
			});
			sock.on("data", (chunk: string) => {
				buf += chunk;
				for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
					const msg = JSON.parse(buf.slice(0, i)) as { id: number; ok: boolean; result?: unknown; error?: string };
					buf = buf.slice(i + 1);
					const p = this.pending.get(msg.id);
					this.pending.delete(msg.id);
					if (msg.ok) p?.res(msg.result);
					else p?.rej(new Error(msg.error ?? "board error"));
				}
			});
		});
	}

	async request<T extends BoardReply>(req: BoardRequest): Promise<T> {
		const sock = await this.connect();
		const id = ++this.seq;
		return new Promise<T>((res, rej) => {
			this.pending.set(id, { res: res as (v: unknown) => void, rej });
			sock.write(`${JSON.stringify({ id, member: this.member, req } satisfies Wire)}\n`);
		});
	}

	close(): void {
		this.sock?.destroy();
	}
}
