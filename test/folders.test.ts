import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { collectFolder, folderFiles, folderState } from "../src/controller/folders.ts";

const dir = (name: string) => realpathSync(mkdtempSync(join(tmpdir(), `swarm-${name}-`)));

/** A member folder with notes/a.txt and b.txt, and a project folder to collect into. */
function setup() {
	const from = dir("member");
	mkdirSync(join(from, "notes"));
	writeFileSync(join(from, "notes", "a.txt"), "a\n");
	writeFileSync(join(from, "b.txt"), "b\n");
	const root = dir("project");
	return { from, root, to: join(root, "swarm-output", "run", "worker-1") };
}

describe("collecting member folders", () => {
	it("copies every file and keeps what is already there", () => {
		const { from, root, to } = setup();
		mkdirSync(to, { recursive: true });
		writeFileSync(join(to, "b.txt"), "mine\n");
		expect(collectFolder(from, to, root)).toEqual({ copied: [join("notes", "a.txt")], skipped: ["b.txt"], failed: [] });
		expect(readFileSync(join(to, "b.txt"), "utf8")).toBe("mine\n");
	});

	it("never follows a symbolic link in the output tree", () => {
		const { from, root, to } = setup();
		const outside = dir("outside");
		mkdirSync(to, { recursive: true });
		symlinkSync(outside, join(to, "notes"));
		expect(collectFolder(from, to, root)).toEqual({ copied: ["b.txt"], skipped: [join("notes", "a.txt")], failed: [] });
		expect(readdirSync(outside)).toEqual([]);
		// A link where a parent of the output folder goes: nothing is copied.
		const { from: from2, root: root2, to: to2 } = setup();
		symlinkSync(outside, join(root2, "swarm-output"));
		expect(collectFolder(from2, to2, root2)).toEqual({
			copied: [],
			skipped: [join("notes", "a.txt"), "b.txt"].sort(),
			failed: [],
		});
		expect(readdirSync(outside)).toEqual([]);
	});

	it("skips a subfolder whose place holds a file, instead of failing", () => {
		const { from, root, to } = setup();
		mkdirSync(to, { recursive: true });
		writeFileSync(join(to, "notes"), "a file\n");
		expect(collectFolder(from, to, root)).toEqual({ copied: ["b.txt"], skipped: [join("notes", "a.txt")], failed: [] });
		expect(readFileSync(join(to, "notes"), "utf8")).toBe("a file\n");
	});

	it("refuses an output folder outside the project", () => {
		const { from } = setup();
		// Both the project and the place outside it belong to this test.
		const outer = dir("outer");
		const root = join(outer, "project");
		mkdirSync(root);
		expect(() => collectFolder(from, join(outer, "elsewhere"), root)).toThrow(/is not inside/);
		expect(readdirSync(outer)).toEqual(["project"]);
	});

	it.skipIf(process.getuid?.() === 0)("reports a failed copy as a failure, not as a file kept", () => {
		const { from, root, to } = setup();
		mkdirSync(to, { recursive: true });
		chmodSync(to, 0o555);
		try {
			const got = collectFolder(from, to, root);
			expect(got.copied).toEqual([]);
			expect(got.skipped).toEqual([]);
			expect(got.failed).toEqual(
				expect.arrayContaining([
					{ path: "b.txt", error: "EACCES" },
					{ path: join("notes", "a.txt"), error: "EACCES" },
				]),
			);
		} finally {
			chmodSync(to, 0o755);
		}
	});

	it("the folders' state changes with any edit", () => {
		const { from } = setup();
		const before = folderState([from]);
		expect(folderState([from])).toBe(before);
		writeFileSync(join(from, "b.txt"), "b2\n");
		expect(folderState([from])).not.toBe(before);
	});

	it("a file's fingerprint includes whether it is executable", () => {
		const { from } = setup();
		const other = mkdtempSync(join(tmpdir(), "swarm-mode-"));
		writeFileSync(join(from, "run.sh"), "echo hi\n", { mode: 0o644 });
		writeFileSync(join(other, "run.sh"), "echo hi\n", { mode: 0o755 });
		chmodSync(join(from, "run.sh"), 0o644);
		chmodSync(join(other, "run.sh"), 0o755);
		// The same bytes, one executable: not the same file.
		expect(folderFiles(from).get("run.sh")).not.toBe(folderFiles(other).get("run.sh"));
		expect(folderFiles(other).get("run.sh")).toMatch(/\+x111$/);
		// Executable by group and others but not its owner (0655): not the same as 0755 either.
		chmodSync(join(from, "run.sh"), 0o655);
		expect(folderFiles(from).get("run.sh")).toMatch(/\+x011$/);
		expect(folderFiles(from).get("run.sh")).not.toBe(folderFiles(other).get("run.sh"));
		chmodSync(join(from, "run.sh"), 0o644);
		// A chmod changes the folder's state; read and write bits alone do not matter.
		const before = folderState([from]);
		chmodSync(join(from, "run.sh"), 0o600);
		expect(folderState([from])).toBe(before);
		chmodSync(join(from, "run.sh"), 0o755);
		const exec = folderState([from]);
		expect(exec).not.toBe(before);
		// A chmod that takes the owner's execute bit away (after a sign-off, say) changes it too.
		chmodSync(join(from, "run.sh"), 0o655);
		expect(folderState([from])).not.toBe(exec);
	});
});
