// Subfolder mode, for a folder that is not in a git repository: each member works in a
// folder of its own, and at the end of the run the folders are copied into the project.
import { createHash } from "node:crypto";
import {
	constants,
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	statSync,
} from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";

/**
 * Generated folders that are never a member's work: caches, installed dependencies and repository
 * data. Running a program or its tests writes them, so they neither count as files nor change a
 * folder's state.
 */
const GENERATED_DIRS = new Set([
	"__pycache__",
	"node_modules",
	".git",
	".venv",
	".pytest_cache",
	".mypy_cache",
	".ruff_cache",
]);
const generated = (name: string, dir: boolean): boolean =>
	dir ? GENERATED_DIRS.has(name) : name.endsWith(".pyc") || name === ".DS_Store";

/** Whether a member's folder holds any file (empty subfolders and generated files do not count). */
export function hasFiles(dir: string): boolean {
	return folderFiles(dir).size > 0;
}

/**
 * Every file under `dir`, by its path relative to `dir` (with `/`), with its fingerprint: a hash of
 * its content, and its execute bits (`+x111`, `+x011`, …) when any is set: a script that runs or not
 * is not the same file, and nor is one only some can run.
 * Generated files (caches, dependencies) are left out.
 */
export function folderFiles(dir: string): Map<string, string> {
	const out = new Map<string, string>();
	const walk = (d: string, rel: string) => {
		if (!existsSync(d)) return;
		for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
			if (generated(e.name, e.isDirectory())) continue;
			const path = join(d, e.name);
			const r = rel ? `${rel}/${e.name}` : e.name;
			if (e.isDirectory()) walk(path, r);
			else if (e.isFile()) {
				const x = statSync(path).mode & 0o111;
				const exec = x ? `+x${x.toString(8).padStart(3, "0")}` : "";
				out.set(r, createHash("sha256").update(readFileSync(path)).digest("hex") + exec);
			}
		}
	};
	walk(dir, "");
	return out;
}

/** One hash of the files under `dir`, by relative path and content, whatever folder holds them. */
export function filesState(dir: string): string {
	const hash = createHash("sha256");
	for (const [rel, h] of folderFiles(dir)) hash.update(`${rel}\0${h}\0`);
	return hash.digest("hex");
}

/** One hash of every file's path and content under these folders: it changes with any edit. */
export function folderState(dirs: string[]): string {
	const hash = createHash("sha256");
	for (const d of dirs) hash.update(`${d}\0${filesState(d)}\0`);
	return hash.digest("hex");
}

export interface Collected {
	/** Files copied, relative to the output folder. */
	copied: string[];
	/**
	 * Files left alone: the output folder already had a file of that name, or a file or symbolic link
	 * where one of its folders goes.
	 */
	skipped: string[];
	/** Files that could not be copied (disk full, I/O or permission errors), with the reason. */
	failed: { path: string; error: string }[];
}

const filesUnder = (dir: string, rel: string): string[] =>
	readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
		e.isDirectory() ? filesUnder(join(dir, e.name), join(rel, e.name)) : e.isFile() ? [join(rel, e.name)] : [],
	);

/**
 * Copy every file under `from` into `to`, keeping the layout. Nothing already in `to` is
 * overwritten or followed: an existing file is skipped, and a subfolder whose place holds a file
 * or a symbolic link is skipped whole. Each skipped file is reported. Symbolic links in `from` are
 * not copied. `to` must not lie under a symbolic link below `root` (the project folder); when it
 * does, nothing is copied.
 */
export function collectFolder(from: string, to: string, root: string): Collected {
	const out: Collected = { copied: [], skipped: [], failed: [] };
	if (!existsSync(from)) return out;
	const rel = relative(root, to);
	if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) throw new Error(`${to} is not inside ${root}`);
	// No symbolic link (or file) may stand where the output folder or one of its parents goes.
	let at = root;
	for (const part of rel.split(sep)) {
		at = join(at, part);
		const st = lstatSync(at, { throwIfNoEntry: false });
		if (st && !st.isDirectory()) {
			out.skipped.push(...filesUnder(from, ""));
			return out;
		}
	}
	const copy = (src: string, dst: string, relPath: string) => {
		const st = lstatSync(dst, { throwIfNoEntry: false });
		if (st && !st.isDirectory()) {
			out.skipped.push(...filesUnder(src, relPath));
			return;
		}
		for (const e of readdirSync(src, { withFileTypes: true })) {
			const s = join(src, e.name);
			const d = join(dst, e.name);
			const r = join(relPath, e.name);
			if (e.isDirectory()) copy(s, d, r);
			else if (e.isFile()) {
				if (lstatSync(d, { throwIfNoEntry: false })) {
					out.skipped.push(r);
					continue;
				}
				try {
					mkdirSync(dst, { recursive: true });
					copyFileSync(s, d, constants.COPYFILE_EXCL);
					out.copied.push(r);
				} catch (err) {
					// Only a name taken in the output folder is a conflict; anything else is a failed copy.
					const code = (err as NodeJS.ErrnoException).code;
					if (code === "EEXIST" || code === "ENOTDIR") out.skipped.push(r);
					else out.failed.push({ path: r, error: code ?? (err as Error).message });
				}
			}
		}
	};
	copy(from, to, "");
	return out;
}
