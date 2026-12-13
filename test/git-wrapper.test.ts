// Members' git is pinned to their worktree (GIT_DIR, GIT_WORK_TREE). The git wrapper first on
// their PATH keeps that pin everywhere except inside a repository nested in the worktree or the
// scratch folder (a submodule, a test's own repository), and for git init and git clone.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { describe, expect, it } from "vitest";
import { findGit, gitWrapper } from "../src/controller/git.ts";

const plain = (cwd: string, ...a: string[]) =>
	execFileSync("git", ["-c", "protocol.file.allow=always", ...a], {
		cwd,
		encoding: "utf8",
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "t",
			GIT_AUTHOR_EMAIL: "t@e",
			GIT_COMMITTER_NAME: "t",
			GIT_COMMITTER_EMAIL: "t@e",
		},
	}).trim();

describe.skipIf(process.platform === "win32")("the members' git wrapper", () => {
	// The user's repository, with a submodule; a run's worktree with the submodule checked out.
	const base = realpathSync(mkdtempSync(join(tmpdir(), "swarm-wrapper-")));
	const lib = join(base, "lib");
	const root = join(base, "app");
	mkdirSync(lib);
	plain(lib, "init", "-q", "-b", "main");
	writeFileSync(join(lib, "lib.txt"), "lib\n");
	plain(lib, "add", ".");
	plain(lib, "commit", "-qm", "lib");
	mkdirSync(root);
	plain(root, "init", "-q", "-b", "main");
	writeFileSync(join(root, "app.txt"), "app\n");
	plain(root, "add", ".");
	plain(root, "commit", "-qm", "app");
	plain(root, "submodule", "add", "-q", lib, "vendor/lib");
	plain(root, "commit", "-qm", "add lib");
	const runDir = join(root, ".pi", "swarms", "run");
	const wt = join(runDir, "worktrees", "worker-1");
	const scratch = join(runDir, "scratch", "worker-1");
	mkdirSync(scratch, { recursive: true });
	plain(root, "worktree", "add", "-q", "-b", "swarm/run/worker-1", wt);
	plain(wt, "submodule", "update", "-q", "--init");
	const gitDir = plain(wt, "rev-parse", "--absolute-git-dir");
	const libHead = plain(lib, "rev-parse", "HEAD");
	const wtHead = plain(wt, "rev-parse", "HEAD");
	const bin = gitWrapper(runDir)!;
	const pin = {
		...process.env,
		GIT_DIR: gitDir,
		GIT_WORK_TREE: wt,
		GIT_AUTHOR_NAME: "t",
		GIT_AUTHOR_EMAIL: "t@e",
		GIT_COMMITTER_NAME: "t",
		GIT_COMMITTER_EMAIL: "t@e",
	};
	const member = {
		...pin,
		PATH: [bin, process.env.PATH].join(delimiter),
		PI_SWARM_GIT: findGit(process.env.PATH),
		PI_SWARM_GIT_DIR: gitDir,
		PI_SWARM_WORKTREE: wt,
		PI_SWARM_SCRATCH_DIR: scratch,
	};
	/** Run a shell command as the member's bash tool would, with its PATH. */
	const sh = (cwd: string, cmd: string, env: NodeJS.ProcessEnv = member) =>
		execFileSync("sh", ["-c", cmd], { cwd, env, encoding: "utf8" }).trim();

	it("finds the real git and writes an executable wrapper", () => {
		expect(findGit(process.env.PATH)).toMatch(/\/git$/);
		expect(sh(wt, "command -v git")).toBe(join(bin, "git"));
	});

	it("lets git inside a submodule of the worktree work on the submodule", () => {
		// The plain pin sends it to the worktree, as the review found.
		expect(sh(join(wt, "vendor", "lib"), "git rev-parse --show-toplevel", { ...pin })).toBe(wt);
		expect(sh(join(wt, "vendor", "lib"), "git rev-parse --show-toplevel")).toBe(join(wt, "vendor", "lib"));
		expect(sh(join(wt, "vendor", "lib"), "git rev-parse HEAD && git status --porcelain")).toBe(libHead);
		expect(sh(wt, "git -C vendor/lib rev-parse --show-toplevel")).toBe(join(wt, "vendor", "lib"));
		expect(sh(wt, "cd vendor/lib/. && git log -1 --format=%s")).toBe("lib");
		// The superproject still sees its submodule.
		expect(sh(wt, "git submodule status")).toContain(libHead);
	});

	it("keeps the pin in the worktree, the user's checkout and anywhere else", () => {
		expect(sh(wt, "git rev-parse --show-toplevel")).toBe(wt);
		expect(sh(root, "git rev-parse --show-toplevel && git rev-parse --abbrev-ref HEAD")).toBe(
			`${wt}\nswarm/run/worker-1`,
		);
		expect(sh(scratch, "git rev-parse --show-toplevel")).toBe(wt);
		expect(sh(base, `git -C ${root} rev-parse --show-toplevel`)).toBe(wt);
		// An overridden pin is left alone (the guard refuses overriding it).
		expect(sh(root, `GIT_DIR=${join(root, ".git")} GIT_WORK_TREE=${root} git rev-parse --show-toplevel`)).toBe(root);
	});

	it("lets a test make and use a repository of its own in the scratch folder", () => {
		expect(
			sh(
				scratch,
				"git init -q fixture && cd fixture && echo x > f && git add f && git commit -qm fixture && git rev-parse --show-toplevel && git log --format=%s",
			),
		).toBe(`${join(scratch, "fixture")}\nfixture`);
		// The worktree's branch did not move.
		expect(plain(wt, "rev-parse", "HEAD")).toBe(wtHead);
	});
});
