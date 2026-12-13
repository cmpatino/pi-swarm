// Git worktrees for editing workers: one checkout and branch per worker, beside the repo's
// .pi/swarms/<id>/ folder. Cleanup removes only clean worktrees and always keeps branches.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
	accessSync,
	constants,
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export async function git(cwd: string, ...args: string[]): Promise<string> {
	const { stdout } = await run("git", args, { cwd, maxBuffer: 16 * 1024 * 1024 });
	return stdout.trim();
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
	const st = lstatSync(path, { throwIfNoEntry: false });
	if (!st) return "missing";
	if (st.isSymbolicLink()) return `link:${hash(readlinkSync(path))}`;
	if (st.isDirectory()) return existsSync(join(path, ".git")) ? `repo:${await repoFingerprint(path)}` : "folder";
	if (st.size > 64 * 1024 * 1024) return `size:${st.size}:${st.mtimeMs}`;
	return hash(readFileSync(path));
}

async function repoFingerprint(dir: string): Promise<string> {
	const g = async (...args: string[]) =>
		(await run("git", ["--no-optional-locks", ...args], { cwd: dir, maxBuffer: 64 * 1024 * 1024 })).stdout;
	try {
		const head = await g("rev-parse", "--verify", "-q", "HEAD").catch(() => "");
		const index = hash(await g("ls-files", "--stage", "-z"));
		const status = await g("status", "--porcelain", "-z", "-uall");
		const files: string[] = [];
		for (const e of status.split("\0"))
			if (e.length > 3) files.push(`${e.slice(3)} ${await fingerprint(join(dir, e.slice(3)))}`);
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
	// -z: paths exactly as they are, renames as "XY new\0old".
	const entries = (await g("status", "--porcelain", "-z", "-uall")).split("\0");
	const lines: string[] = [];
	const files: Record<string, string> = {};
	for (let i = 0; i < entries.length; i++) {
		const e = entries[i]!;
		if (e.length < 4) continue;
		const xy = e.slice(0, 2);
		const path = e.slice(3);
		lines.push(`${xy} ${path}`);
		files[path] = await fingerprint(join(root, path));
		// A rename or copy names its source next.
		if (xy[0] === "R" || xy[0] === "C") {
			const from = entries[++i];
			if (from) files[from] = await fingerprint(join(root, from));
		}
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

/**
 * Before a forced checkout of `target` in `worktree`, keep what it would destroy: files changed
 * from HEAD are copied, and untracked or ignored files at a path `target` tracks (or needs as a
 * folder, or under a file it tracks) are moved, into `dir` at the same relative paths. Returns
 * the paths kept, in order.
 */
export async function setAside(worktree: string, target: string, dir: string): Promise<string[]> {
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
	const kept: string[] = [];
	const keep = (p: string, move: boolean) => {
		const from = join(worktree, p);
		const st = lstatSync(from, { throwIfNoEntry: false });
		if (!st || st.isDirectory()) return;
		const to = join(dir, p);
		mkdirSync(dirname(to), { recursive: true });
		cpSync(from, to, { verbatimSymlinks: true });
		if (move) rmSync(from);
		kept.push(p);
	};
	for (const p of await list("diff", "--name-only", "-z", "HEAD")) keep(p, false);
	for (const p of await list("ls-files", "--others", "-z")) if (inTheWay(p)) keep(p, true);
	return kept;
}
