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
	return { member, branch, path };
}

/** A detached checkout of the base commit for a read-only member, so its commands never touch the user's checkout. */
export async function addScratchWorktree(
	root: string,
	runDir: string,
	member: string,
	base: string,
): Promise<Worktree> {
	const path = join(runDir, "worktrees", member);
	await git(root, "worktree", "add", "--detach", path, base);
	return { member, branch: "", path, scratch: true };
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
