// The end-of-run check of the user's checkout: what it sees change.
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkoutChanges, checkoutState } from "../src/controller/git.ts";

const env = {
	...process.env,
	GIT_AUTHOR_NAME: "t",
	GIT_AUTHOR_EMAIL: "t@e",
	GIT_COMMITTER_NAME: "t",
	GIT_COMMITTER_EMAIL: "t@e",
};
const git = (cwd: string, ...a: string[]) =>
	execFileSync("git", ["-c", "protocol.file.allow=always", ...a], { cwd, encoding: "utf8", env }).trim();

/** A repository with a submodule at vendor/lib, whose file lib.txt the user has already edited. */
function dirtySubmodule(): { root: string; sub: string } {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "swarm-checkout-")));
	const lib = join(base, "lib");
	const root = join(base, "app");
	mkdirSync(lib);
	git(lib, "init", "-q", "-b", "main");
	writeFileSync(join(lib, "lib.txt"), "lib\n");
	git(lib, "add", ".");
	git(lib, "commit", "-qm", "lib");
	mkdirSync(root);
	git(root, "init", "-q", "-b", "main");
	writeFileSync(join(root, "app.txt"), "app\n");
	git(root, "add", ".");
	git(root, "commit", "-qm", "app");
	git(root, "submodule", "add", "-q", lib, "vendor/lib");
	git(root, "commit", "-qm", "add lib");
	const sub = join(root, "vendor", "lib");
	writeFileSync(join(sub, "lib.txt"), "the user's edit\n");
	return { root, sub };
}

describe("checkoutState and checkoutChanges", () => {
	it("sees a further edit inside a submodule that was already dirty", async () => {
		const { root, sub } = dirtySubmodule();
		const before = await checkoutState(root);
		expect(before.status).toBe(" M vendor/lib");
		expect(checkoutChanges(before, await checkoutState(root))).toEqual([]);
		appendFileSync(join(sub, "lib.txt"), "overwritten by the run\n");
		expect(checkoutChanges(before, await checkoutState(root))).toEqual([
			"changed again (it was already uncommitted): vendor/lib",
		]);
	});

	it("sees a new file, staging and a commit inside a dirty submodule", async () => {
		const { root, sub } = dirtySubmodule();
		const before = await checkoutState(root);
		writeFileSync(join(sub, "new.txt"), "x\n");
		const untracked = await checkoutState(root);
		expect(checkoutChanges(before, untracked).join(" ")).toContain("vendor/lib");
		git(sub, "add", "new.txt");
		const staged = await checkoutState(root);
		expect(checkoutChanges(untracked, staged).join(" ")).toContain("vendor/lib");
		git(sub, "commit", "-qm", "run's commit");
		expect(checkoutChanges(staged, await checkoutState(root)).join(" ")).toContain("vendor/lib");
	});
});

describe("checkoutState in a nested repository with a rename", () => {
	it("reads a staged rename's source as a path, not as a status entry", async () => {
		const { root, sub } = dirtySubmodule();
		writeFileSync(join(sub, "foo.env"), "x\n");
		writeFileSync(join(sub, ".gitignore"), ".env\n");
		git(sub, "add", "foo.env", ".gitignore");
		git(sub, "commit", "-qm", "foo.env");
		git(sub, "mv", "foo.env", "renamed.env");
		writeFileSync(join(sub, ".env"), "ignored\n");
		const before = await checkoutState(root);
		// An ignored file is not part of the status: changing it changes nothing git reports.
		writeFileSync(join(sub, ".env"), "ignored, changed\n");
		expect(checkoutChanges(before, await checkoutState(root))).toEqual([]);
		// The renamed file itself still counts.
		appendFileSync(join(sub, "renamed.env"), "y\n");
		expect(checkoutChanges(before, await checkoutState(root))).toEqual([
			"changed again (it was already uncommitted): vendor/lib",
		]);
	});
});
