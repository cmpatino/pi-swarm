// Git worktrees for editing workers: one checkout and branch per worker, beside the repo's
// .pi/swarms/<id>/ folder. Cleanup removes only clean worktrees and always keeps branches.
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	accessSync,
	constants,
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { inside } from "../paths.ts";

const run = promisify(execFile);

export async function git(cwd: string, ...args: string[]): Promise<string> {
	const { stdout } = await run("git", args, { cwd, maxBuffer: 16 * 1024 * 1024 });
	return stdout.trim();
}

/**
 * The commit checked out in `cwd`, read synchronously so it can be recorded with the post that
 * claims it; undefined when there is none or git fails.
 */
export function headSync(cwd: string): string | undefined {
	try {
		return execFileSync("git", ["rev-parse", "--verify", "-q", "HEAD^{commit}"], {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
	} catch {
		return undefined;
	}
}

export async function repoRoot(cwd: string): Promise<string | undefined> {
	try {
		return await git(cwd, "rev-parse", "--show-toplevel");
	} catch {
		return undefined;
	}
}

/** Whether the repository has a commit to branch from (an unborn branch has none). */
export async function hasCommit(root: string): Promise<boolean> {
	return git(root, "rev-parse", "--verify", "-q", "HEAD^{commit}").then(
		() => true,
		() => false,
	);
}

/**
 * A commit of the working tree, for a repository with no commits yet, so worktrees have a base.
 * It is built in a private index (`indexFile`) and gets no ref: the user's HEAD, branch, index and
 * config are untouched. Ignored files and the `exclude` globs are left out; an empty tree gives an
 * empty commit. Author and committer are whoever git resolves (`git var`); a role it cannot resolve
 * is pi-swarm.
 */
export async function snapshotCommit(root: string, indexFile: string, exclude: string[]): Promise<string> {
	const env: NodeJS.ProcessEnv = { ...process.env, GIT_INDEX_FILE: indexFile };
	const g = async (...args: string[]) => (await run("git", args, { cwd: root, env })).stdout.trim();
	for (const role of ["AUTHOR", "COMMITTER"]) {
		if (await g("var", `GIT_${role}_IDENT`).then(Boolean, () => false)) continue;
		env[`GIT_${role}_NAME`] = "pi-swarm";
		env[`GIT_${role}_EMAIL`] = "pi-swarm@localhost";
	}
	await g("add", "-A", "--", ".", ...exclude.map((p) => `:(exclude,glob)${p}`));
	return g("commit-tree", await g("write-tree"), "-m", "pi-swarm base");
}

export interface Worktree {
	member: string;
	branch: string;
	path: string;
	/** A detached scratch checkout for a read-only member. Kept like any worktree when dirty. */
	scratch?: boolean;
	/** The worktree's own git directory (<repo>/.git/worktrees/<name>), which members' git is pinned to. */
	gitDir?: string;
}

/** Add a worktree on a new branch from the run's base commit. Branch names are unique per run. */
export async function addWorktree(
	root: string,
	runDir: string,
	member: string,
	branch: string,
	base: string,
): Promise<Worktree> {
	const path = join(runDir, "worktrees", member);
	await git(root, "worktree", "add", "-b", branch, path, base);
	return { member, branch, path, gitDir: await git(path, "rev-parse", "--absolute-git-dir") };
}

/**
 * A detached checkout of the base commit (where the team branch starts) for a read-only member, so
 * its commands never touch the user's checkout. It stays detached: a branch checked out there would
 * refuse the workers' pushes.
 */
export async function addScratchWorktree(
	root: string,
	runDir: string,
	member: string,
	base: string,
): Promise<Worktree> {
	const path = join(runDir, "worktrees", member);
	await git(root, "worktree", "add", "--detach", path, base);
	return { member, branch: "", path, scratch: true, gitDir: await git(path, "rev-parse", "--absolute-git-dir") };
}

export async function isDirty(path: string): Promise<boolean> {
	return (await git(path, "status", "--porcelain")) !== "";
}

export interface CleanupResult {
	removed: Worktree[];
	kept: { worktree: Worktree; reason: string }[];
}

/**
 * Remove clean worktrees; keep dirty or broken ones so no edit is lost, including a read-only
 * member's scratch checkout (it may hold a report or reproduction). Branches stay either way.
 */
export async function cleanupWorktrees(root: string, trees: Worktree[]): Promise<CleanupResult> {
	const out: CleanupResult = { removed: [], kept: [] };
	for (const wt of trees) {
		if (!existsSync(wt.path)) continue;
		try {
			if (await isDirty(wt.path)) {
				out.kept.push({ worktree: wt, reason: "uncommitted changes" });
				continue;
			}
			await git(root, "worktree", "remove", wt.path);
			out.removed.push(wt);
		} catch (err) {
			out.kept.push({ worktree: wt, reason: err instanceof Error ? err.message.split("\n")[0]! : String(err) });
		}
	}
	return out;
}

/** The user's checkout as a run found it: what HEAD names, where it points, and what is uncommitted. */
export interface CheckoutState {
	/** The branch checked out (refs/heads/<name>), or undefined when HEAD is detached. */
	branch: string | undefined;
	/** The commit HEAD points at; undefined in a repository with no commits. */
	head: string | undefined;
	/** `git status --porcelain` of the checkout, untracked files listed one by one. */
	status: string;
	/**
	 * What each file `status` lists holds: a hash of its contents ("missing" when deleted), so a
	 * further edit to a file that was already changed or untracked is seen too.
	 */
	files: Record<string, string>;
	/** A hash of the index (`git ls-files --stage`): what is staged, including further staging. */
	index: string;
	/** A hash of the repository's config file, which every checkout and worktree shares. */
	config: string;
	/** Local branches, tags and the stash outside the run's namespace: `<ref> <sha>` lines. */
	refs: string;
}

const hash = (data: string | Buffer) => createHash("sha1").update(data).digest("hex");

/**
 * A file's contents as a hash, without reading huge files whole: those go by size and time. A
 * repository nested in the checkout (a submodule, which git status lists as one entry) goes by
 * its own HEAD, index and uncommitted files, so a further edit inside a dirty submodule is seen.
 */
async function fingerprint(path: string): Promise<string> {
	const st = lstatIfAny(path);
	if (!st) return "missing";
	if (st.isSymbolicLink()) return `link:${hash(readlinkSync(path))}`;
	if (st.isDirectory()) return existsSync(join(path, ".git")) ? `repo:${await repoFingerprint(path)}` : "folder";
	if (st.size > 64 * 1024 * 1024) return `size:${st.size}:${st.mtimeMs}`;
	return hash(readFileSync(path));
}

/**
 * The entries of `git status --porcelain -z`: `XY path`, then, for a rename or copy, its source
 * path as a record of its own.
 */
function statusEntries(out: string): { xy: string; path: string; from?: string }[] {
	const records = out.split("\0");
	const entries: { xy: string; path: string; from?: string }[] = [];
	for (let i = 0; i < records.length; i++) {
		const e = records[i]!;
		if (e.length < 4) continue;
		const xy = e.slice(0, 2);
		const entry: { xy: string; path: string; from?: string } = { xy, path: e.slice(3) };
		if (xy[0] === "R" || xy[0] === "C") entry.from = records[++i] || undefined;
		entries.push(entry);
	}
	return entries;
}

/** Every path `git status --porcelain -z` names, a rename's source included. */
const statusPaths = (out: string) => statusEntries(out).flatMap((e) => (e.from ? [e.path, e.from] : [e.path]));

async function repoFingerprint(dir: string): Promise<string> {
	const g = async (...args: string[]) =>
		(await run("git", ["--no-optional-locks", ...args], { cwd: dir, maxBuffer: 64 * 1024 * 1024 })).stdout;
	try {
		const head = await g("rev-parse", "--verify", "-q", "HEAD").catch(() => "");
		const index = hash(await g("ls-files", "--stage", "-z"));
		const status = await g("status", "--porcelain", "-z", "-uall");
		const files: string[] = [];
		for (const path of statusPaths(status)) files.push(`${path} ${await fingerprint(join(dir, path))}`);
		return hash([head, index, status, ...files].join("\n"));
	} catch {
		return "unreadable";
	}
}

/**
 * Read the user's checkout. `ignore` is a ref prefix left out of `refs` (the run's own branches,
 * `refs/heads/swarm/<run-id>/`). It only reads: no optional locks, so it never races the user's
 * own git commands, and no index refresh is written.
 */
export async function checkoutState(root: string, ignore?: string): Promise<CheckoutState> {
	const g = async (...args: string[]) =>
		(await run("git", ["--no-optional-locks", ...args], { cwd: root, maxBuffer: 64 * 1024 * 1024 })).stdout;
	const branch = (await g("symbolic-ref", "-q", "--short", "HEAD").catch(() => "")).trim();
	const head = (await g("rev-parse", "--verify", "-q", "HEAD^{commit}").catch(() => "")).trim();
	// -z: paths exactly as they are, a rename's source as a record of its own.
	const lines: string[] = [];
	const files: Record<string, string> = {};
	for (const e of statusEntries(await g("status", "--porcelain", "-z", "-uall"))) {
		lines.push(`${e.xy} ${e.path}`);
		files[e.path] = await fingerprint(join(root, e.path));
		if (e.from) files[e.from] = await fingerprint(join(root, e.from));
	}
	const common = resolve(root, (await g("rev-parse", "--git-common-dir")).trim());
	const configFile = join(common, "config");
	const refs = (await g("for-each-ref", "--format=%(refname) %(objectname)", "refs/heads", "refs/tags", "refs/stash"))
		.split("\n")
		.filter((l) => l && !(ignore && l.startsWith(ignore)))
		.join("\n");
	return {
		branch: branch || undefined,
		head: head || undefined,
		status: lines.join("\n"),
		files,
		index: hash(await g("ls-files", "--stage", "-z")),
		config: existsSync(configFile) ? hash(readFileSync(configFile)) : "missing",
		refs,
	};
}

const short = (sha: string | undefined) => (sha ? sha.slice(0, 7) : "no commit");

/** A few paths: the first five, then how many more. */
const list = (ps: string[]) => `${ps.slice(0, 5).join(", ")}${ps.length > 5 ? ` and ${ps.length - 5} more` : ""}`;

/**
 * How the user's checkout changed between two states, one plain line per change, or an empty list.
 * File changes are summarised by count and their first few paths.
 */
export function checkoutChanges(before: CheckoutState, after: CheckoutState): string[] {
	const out: string[] = [];
	const name = (s: CheckoutState) => (s.branch ? `branch ${s.branch}` : `a detached HEAD at ${short(s.head)}`);
	if (before.branch !== after.branch) out.push(`HEAD moved from ${name(before)} to ${name(after)}`);
	else if (before.head !== after.head)
		out.push(`${before.branch ?? "HEAD"} moved from ${short(before.head)} to ${short(after.head)}`);
	const lines = (s: string) => new Set(s.split("\n").filter(Boolean));
	const was = lines(before.status);
	const now = lines(after.status);
	const added = [...now].filter((l) => !was.has(l)).map((l) => l.slice(3));
	const gone = [...was].filter((l) => !now.has(l)).map((l) => l.slice(3));
	// Listed the same way before and after, but its contents changed: edited again during the run.
	const again = [...now]
		.filter((l) => was.has(l))
		.map((l) => l.slice(3))
		.filter((p) => before.files[p] !== undefined && after.files[p] !== undefined && before.files[p] !== after.files[p]);
	if (added.length) out.push(`new or changed: ${list(added)}`);
	if (gone.length) out.push(`no longer changed or untracked: ${list(gone)}`);
	if (again.length) out.push(`changed again (it was already uncommitted): ${list(again)}`);
	if (before.index !== after.index && !added.length && !gone.length && !again.length && before.head === after.head)
		out.push("the staged changes (git diff --cached) changed");
	if (before.config !== after.config)
		out.push("the repository's config (.git/config) changed: check it with git config --list --local");
	if (before.refs !== after.refs) {
		const map = (s: string) =>
			new Map(
				s
					.split("\n")
					.filter(Boolean)
					.map((l) => l.split(" ") as [string, string]),
			);
		const a = map(before.refs);
		const b = map(after.refs);
		// The branch checked out before or after is told above.
		const told = [before.branch, after.branch].map((x) => x && `refs/heads/${x}`);
		const moved = [...new Set([...a.keys(), ...b.keys()])]
			.filter((r) => a.get(r) !== b.get(r) && !told.includes(r))
			.map((r) => {
				const n = r.replace(/^refs\/(heads|tags)\//, "");
				return !a.has(r)
					? `${n} (new)`
					: !b.has(r)
						? `${n} (deleted)`
						: `${n} (${short(a.get(r))} to ${short(b.get(r))})`;
			});
		if (moved.length) out.push(`branches, tags or the stash changed: ${list(moved)}`);
	}
	return out;
}

/**
 * The `git` a pinned member finds first on its PATH. Members' git is pinned to their own worktree
 * (GIT_DIR, GIT_WORK_TREE), so git run from any folder acts on that checkout and never on the
 * user's. The pin would also send git run inside a repository nested in the worktree or the
 * scratch folder (a submodule, or a repository a test makes) to the worktree, so this wrapper lifts
 * it there, and for git init and git clone, which make a repository of their own. Elsewhere,
 * including the user's checkout, the pin stays. A program that runs git by its full path keeps
 * the pin too.
 */
const GIT_WRAPPER = `#!/bin/sh
# pi-swarm: git for a swarm member (see gitWrapper in src/controller/git.ts).
if [ -n "\${PI_SWARM_GIT_DIR:-}" ] && [ "\${GIT_DIR:-}" = "$PI_SWARM_GIT_DIR" ]; then
	dir=$(pwd -P)
	want=
	sub=
	for a in "$@"; do
		if [ "$want" = C ]; then
			dir=$(cd "$dir" 2>/dev/null && cd "$a" 2>/dev/null && pwd -P) || dir=
			want=
			continue
		elif [ -n "$want" ]; then
			want=
			continue
		fi
		case $a in
		-C) want=C ;;
		-c | --namespace | --config-env | --git-dir | --work-tree | --super-prefix) want=skip ;;
		-*) ;;
		*)
			sub=$a
			break
			;;
		esac
	done
	lift=
	case $sub in
	init | clone) lift=1 ;;
	esac
	if [ -z "$lift" ] && [ -n "$dir" ]; then
		for top in "\${PI_SWARM_WORKTREE:-}" "\${PI_SWARM_SCRATCH_DIR:-}"; do
			[ -n "$top" ] || continue
			case "$dir/" in
			"$top"/?*) ;;
			*) continue ;;
			esac
			p=$dir
			while [ "$p" != "$top" ] && [ "$p" != / ]; do
				if [ -e "$p/.git" ]; then
					lift=1
					break
				fi
				p=$(dirname "$p")
			done
			[ -n "$lift" ] && break
		done
	fi
	[ -n "$lift" ] && unset GIT_DIR GIT_WORK_TREE
fi
exec "$PI_SWARM_GIT" "$@"
`;

/** The git executable on `path` (a PATH value), as an absolute path, or undefined. */
export function findGit(path: string | undefined): string | undefined {
	if (process.platform === "win32") return undefined;
	for (const dir of (path ?? "").split(delimiter)) {
		if (!isAbsolute(dir)) continue;
		const file = join(dir, "git");
		try {
			accessSync(file, constants.X_OK);
			if (statSync(file).isFile()) return file;
		} catch {}
	}
	return undefined;
}

/**
 * Write the members' git wrapper into `<runDir>/bin` and return that folder, to put first on a
 * pinned member's PATH. Undefined (members keep the plain pin) on Windows, which has no sh.
 */
export function gitWrapper(runDir: string): string | undefined {
	if (process.platform === "win32") return undefined;
	const bin = join(runDir, "bin");
	mkdirSync(bin, { recursive: true });
	writeFileSync(join(bin, "git"), GIT_WRAPPER, { mode: 0o755 });
	return bin;
}

/** lstat, or undefined when nothing is there, including when an ancestor is now a file. */
function lstatIfAny(path: string) {
	try {
		return lstatSync(path, { throwIfNoEntry: false });
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOTDIR") return undefined;
		throw err;
	}
}

/**
 * Make the folder `rel` inside `root`, one component at a time, refusing any component that is
 * already there as something other than a real folder (a link copied in earlier, say), so nothing
 * is ever made outside `root`.
 */
export function mkdirInside(root: string, rel: string): void {
	let cur = root;
	// A backslash separates folders only on Windows: on POSIX it is part of a name.
	const separators = process.platform === "win32" ? /[\\/]+/ : /\/+/;
	for (const part of rel.split(separators).filter((x) => x && x !== ".")) {
		if (part === "..") throw new Error(`refusing to make ${rel} outside ${root}`);
		cur = join(cur, part);
		const st = lstatSync(cur, { throwIfNoEntry: false });
		if (!st) mkdirSync(cur);
		else if (!st.isDirectory()) throw new Error(`refusing to make ${rel} in ${root}: ${part} is not a folder`);
	}
}

/**
 * Before a forced checkout of `target` in `worktree`, keep what it would destroy: files changed
 * from HEAD are copied, and untracked or ignored files and folders (a repository of the member's
 * own, say) at a path `target` tracks, needs as a folder, or puts files under, are moved, into a
 * new folder under `parent` at the same relative paths. `parent` must be the controller's, not
 * the member's: the new folder is made fresh, and nothing is written outside it. Returns the
 * folder (undefined when nothing was kept), the paths kept, in order, and what stopped it early.
 */
export async function setAside(
	worktree: string,
	target: string,
	parent: string,
	prefix: string,
): Promise<{ dir: string | undefined; kept: string[]; error?: string }> {
	const list = async (...args: string[]) =>
		(await run("git", args, { cwd: worktree, maxBuffer: 64 * 1024 * 1024 })).stdout.split("\0").filter(Boolean);
	const tracked = new Set(await list("ls-tree", "-r", "-z", "--name-only", target));
	const folders = new Set<string>();
	for (const p of tracked) for (let d = dirname(p); d !== "."; d = dirname(d)) folders.add(d);
	const inTheWay = (p: string) => {
		if (tracked.has(p) || folders.has(p)) return true;
		for (let d = dirname(p); d !== "."; d = dirname(d)) if (tracked.has(d)) return true;
		return false;
	};
	let dir: string | undefined;
	let real = "";
	const kept: string[] = [];
	const keep = (entry: string, move: boolean) => {
		// git lists an untracked repository as "path/".
		const p = entry.replace(/\/+$/, "");
		const from = join(worktree, p);
		const st = lstatIfAny(from);
		// A changed submodule stays where it is: the checkout does not remove it.
		if (!st || (st.isDirectory() && !move)) return;
		if (!dir) {
			mkdirSync(parent, { recursive: true });
			dir = mkdtempSync(join(parent, prefix));
			real = realpathSync(dir);
		}
		const to = join(dir, p);
		// Only folders made here, inside the fresh one: never follow a link out of it.
		mkdirInside(dir, dirname(p));
		if (!inside(real, realpathSync(dirname(to)))) throw new Error(`refusing to keep ${p} outside ${dir}`);
		cpSync(from, to, { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false });
		if (move) rmSync(from, { recursive: true, force: true });
		kept.push(p);
	};
	try {
		// Moves first: a file or link in place of a tracked folder goes before its old files are read.
		// An untracked repository inside the checkout is one entry ("path/"), kept whole.
		for (const p of await list("ls-files", "--others", "-z")) {
			const name = p.replace(/\/+$/, "");
			const under = p.endsWith("/") && [...tracked, ...folders].some((t) => t.startsWith(`${name}/`));
			if (inTheWay(name) || under) keep(p, true);
		}
		for (const p of await list("diff", "--name-only", "-z", "HEAD")) keep(p, false);
	} catch (err) {
		return { dir, kept, error: (err as Error).message };
	}
	return { dir, kept };
}
