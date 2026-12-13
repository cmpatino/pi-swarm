// Where a member's file operations land on disk, shared by the write/edit and bash guardrails.
import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const inside = (dir: string, abs: string) => {
	const rel = relative(dir, abs);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/**
 * The absolute path Pi's write and edit tools act on (their resolveToCwd, which the package does
 * not export): Unicode spaces become plain ones, a leading @ is dropped, ~ is the home folder, and
 * file:// URLs are paths.
 */
export function toolPath(path: string, cwd: string): string {
	let p = path.replace(UNICODE_SPACES, " ");
	if (p.startsWith("@")) p = p.slice(1);
	if (p === "~") p = homedir();
	else if (p.startsWith("~/")) p = join(homedir(), p.slice(2));
	else if (/^file:\/\//.test(p)) p = fileURLToPath(p);
	return resolve(cwd, p);
}

/**
 * Where a write to `abs` lands on disk: the real path of its deepest existing ancestor, with the
 * rest appended. Undefined when the path or an ancestor is a dangling symbolic link, whose target
 * the write would create wherever it points.
 */
export function landsAt(abs: string): string | undefined {
	const rest: string[] = [];
	let cur = abs;
	for (;;) {
		try {
			return join(realpathSync(cur), ...rest.reverse());
		} catch {
			if (lstatSync(cur, { throwIfNoEntry: false })) return undefined;
			const up = dirname(cur);
			if (up === cur) return undefined;
			rest.push(basename(cur));
			cur = up;
		}
	}
}
