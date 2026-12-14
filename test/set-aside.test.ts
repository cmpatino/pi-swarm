// What the controller keeps from the verifier's checkout before moving it to the team branch's
// latest commit with a forced checkout.
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { mkdirInside, setAside } from "../src/controller/git.ts";

const env = {
	...process.env,
	GIT_AUTHOR_NAME: "t",
	GIT_AUTHOR_EMAIL: "t@e",
	GIT_COMMITTER_NAME: "t",
	GIT_COMMITTER_EMAIL: "t@e",
};
const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8", env }).trim();

/**
 * A repository whose first commit has `files`, a verifier-like detached worktree on it, and a
 * landed commit made by `land` (run in the main checkout). Returns the worktree, the landed commit
 * and a controller-owned parent folder for kept files.
 */
function setup(files: Record<string, string>, land: (root: string) => void) {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "swarm-aside-")));
	const root = join(base, "repo");
	mkdirSync(root);
	git(root, "init", "-q", "-b", "main");
	for (const [p, c] of Object.entries(files)) {
		mkdirSync(join(root, p, ".."), { recursive: true });
		writeFileSync(join(root, p), c);
	}
	git(root, "add", ".");
	git(root, "commit", "-qm", "base");
	const wt = join(base, "verifier");
	git(root, "worktree", "add", "-q", "--detach", wt);
	land(root);
	git(root, "add", "-A");
	git(root, "commit", "-qm", "landed");
	return { base, wt, head: git(root, "rev-parse", "HEAD"), parent: join(base, "kept", "verifier") };
}

const follow = async (wt: string, head: string, parent: string) => {
	const aside = await setAside(wt, head, parent, "wake-2-");
	expect(aside.error).toBeUndefined();
	git(wt, "checkout", "-q", "--force", "--detach", head);
	return aside;
};

describe("setAside", () => {
	it("keeps a repository of the verifier's own whose path the landed commit now tracks", async () => {
		const { wt, head, parent } = setup({ "README.md": "hi\n" }, (root) => {
			writeFileSync(join(root, "fixture"), "landed\n");
		});
		// The verifier made a test repository at that path.
		const fixture = join(wt, "fixture");
		mkdirSync(fixture);
		git(fixture, "init", "-q", "-b", "main");
		writeFileSync(join(fixture, "case.txt"), "my case\n");
		git(fixture, "add", ".");
		git(fixture, "commit", "-qm", "case");
		const aside = await follow(wt, head, parent);
		expect(aside.kept).toEqual(["fixture"]);
		expect(readFileSync(join(wt, "fixture"), "utf8")).toBe("landed\n");
		expect(readFileSync(join(aside.dir!, "fixture", "case.txt"), "utf8")).toBe("my case\n");
		expect(git(join(aside.dir!, "fixture"), "log", "--format=%s")).toBe("case");
	});

	it("keeps a repository whose folder the landed commit puts files in", async () => {
		const { wt, head, parent } = setup({ "README.md": "hi\n" }, (root) => {
			mkdirSync(join(root, "fixture"));
			writeFileSync(join(root, "fixture", "case.txt"), "landed\n");
		});
		mkdirSync(join(wt, "fixture"));
		git(join(wt, "fixture"), "init", "-q");
		writeFileSync(join(wt, "fixture", "case.txt"), "my case\n");
		const aside = await follow(wt, head, parent);
		expect(aside.kept).toEqual(["fixture"]);
		expect(readFileSync(join(wt, "fixture", "case.txt"), "utf8")).toBe("landed\n");
		expect(readFileSync(join(aside.dir!, "fixture", "case.txt"), "utf8")).toBe("my case\n");
		expect(existsSync(join(aside.dir!, "fixture", ".git"))).toBe(true);
	});

	it("keeps a file the verifier put where a tracked folder was", async () => {
		const { wt, head, parent } = setup({ "src/a.py": "a\n", "README.md": "hi\n" }, (root) => {
			writeFileSync(join(root, "src", "a.py"), "a2\n");
		});
		rmSync(join(wt, "src"), { recursive: true });
		writeFileSync(join(wt, "src"), "the verifier's notes\n");
		const aside = await follow(wt, head, parent);
		expect(aside.kept).toEqual(["src"]);
		expect(readFileSync(join(wt, "src", "a.py"), "utf8")).toBe("a2\n");
		expect(readFileSync(join(aside.dir!, "src"), "utf8")).toBe("the verifier's notes\n");
	});

	it("writes only into a fresh folder of its own, whatever is already beside it", async () => {
		const { base, wt, head, parent } = setup({ "README.md": "hi\n" }, (root) => {
			writeFileSync(join(root, "case.py"), "landed\n");
		});
		writeFileSync(join(wt, "case.py"), "mine\n");
		writeFileSync(join(wt, "README.md"), "edited\n");
		// A link where an earlier, predictable path was: it is never written through.
		const outside = join(base, "outside");
		mkdirSync(outside);
		mkdirSync(parent, { recursive: true });
		symlinkSync(outside, join(parent, "wake-2"));
		const aside = await follow(wt, head, parent);
		expect(aside.kept).toEqual(["case.py", "README.md"]);
		expect(realpathSync(aside.dir!).startsWith(`${realpathSync(parent)}/wake-2-`)).toBe(true);
		expect(readdirSync(outside)).toEqual([]);
		expect(readFileSync(join(aside.dir!, "README.md"), "utf8")).toBe("edited\n");
		// Nothing to keep: no folder is made.
		expect((await setAside(wt, head, parent, "wake-3-")).dir).toBeUndefined();
	});

	it("never makes a folder through a link an earlier entry copied in", () => {
		const base = realpathSync(mkdtempSync(join(tmpdir(), "swarm-aside-link-")));
		const dir = join(base, "kept");
		const outside = join(base, "outside");
		mkdirSync(dir);
		mkdirSync(outside);
		// An earlier entry kept as a relative link that points out of the folder.
		symlinkSync("../outside", join(dir, "lib"));
		expect(() => mkdirInside(dir, "lib/sub")).toThrow(/lib is not a folder/);
		expect(() => mkdirInside(dir, "../outside/sub")).toThrow(/outside/);
		expect(readdirSync(outside)).toEqual([]);
		// Real folders are made, and made again without complaint.
		mkdirInside(dir, "src/deep");
		mkdirInside(dir, "src/deep");
		expect(readdirSync(join(dir, "src"))).toEqual(["deep"]);
	});

	it.skipIf(process.platform === "win32")("on POSIX a backslash is part of a folder's name, not a separator", () => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), "swarm-aside-bs-")));
		mkdirInside(dir, "a\\b/c");
		expect(readdirSync(dir)).toEqual(["a\\b"]);
		expect(readdirSync(join(dir, "a\\b"))).toEqual(["c"]);
	});
});
