// Subfolder mode, for a folder that is not in a git repository: each member works in a
// folder of its own, and at the end of the run the folders are copied into the project.
import { createHash } from "node:crypto";
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";

/** Whether a member's folder holds any file (empty subfolders do not count). */
export function hasFiles(dir: string): boolean {
	if (!existsSync(dir)) return false;
	return readdirSync(dir, { withFileTypes: true }).some((e) =>
		e.isDirectory() ? hasFiles(join(dir, e.name)) : e.isFile(),
	);
}

/** One hash of every file's path and content under these folders: it changes with any edit. */
export function folderState(dirs: string[]): string {
	const hash = createHash("sha256");
	const walk = (dir: string, rel: string) => {
		if (!existsSync(dir)) return;
		for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
			const path = join(dir, e.name);
			if (e.isDirectory()) walk(path, `${rel}/${e.name}`);
			else if (e.isFile()) hash.update(`${rel}/${e.name}\0`).update(readFileSync(path)).update("\0");
		}
	};
	for (const d of dirs) {
		hash.update(`${d}\0`);
		walk(d, "");
	}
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
