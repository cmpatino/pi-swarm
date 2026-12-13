// Git worktrees for editing workers: one checkout and branch per worker, beside the repo's
// .pi/swarms/<id>/ folder. Cleanup removes only clean worktrees and always keeps branches.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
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
}

export async function checkoutState(root: string): Promise<CheckoutState> {
	const branch = await git(root, "symbolic-ref", "-q", "--short", "HEAD").catch(() => undefined);
	const head = await git(root, "rev-parse", "--verify", "-q", "HEAD^{commit}").catch(() => undefined);
	// No optional locks: reading the status must not race the user's own git commands.
	const { stdout } = await run("git", ["--no-optional-locks", "status", "--porcelain", "-uall"], {
		cwd: root,
		maxBuffer: 16 * 1024 * 1024,
	});
	return { branch: branch || undefined, head, status: stdout.trimEnd() };
}

const short = (sha: string | undefined) => (sha ? sha.slice(0, 7) : "no commit");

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
	if (before.status !== after.status) {
		const lines = (s: string) => new Set(s.split("\n").filter(Boolean));
		const was = lines(before.status);
		const now = lines(after.status);
		const added = [...now].filter((l) => !was.has(l)).map((l) => l.slice(3));
		const gone = [...was].filter((l) => !now.has(l)).map((l) => l.slice(3));
		const list = (ps: string[]) => `${ps.slice(0, 5).join(", ")}${ps.length > 5 ? ` and ${ps.length - 5} more` : ""}`;
		if (added.length) out.push(`new or changed: ${list(added)}`);
		if (gone.length) out.push(`no longer changed or untracked: ${list(gone)}`);
	}
	return out;
}
