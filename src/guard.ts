// The bash guardrail for swarm members: a best-effort read of a bash command that refuses what
// would leave the member's workspace or move the user's checkout. It reads the command's words, not
// what they do at run time, so a script, a variable it cannot expand or another program's own file
// writes are not caught. The controller also pins git to the member's worktree (GIT_DIR and
// GIT_WORK_TREE), so a git command the guard misses still acts on the member's own checkout.
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { inside, landsAt } from "./paths.ts";

export interface GuardContext {
	/** The member's workspace: its worktree, or its own folder. */
	cwd: string;
	/** Its private scratch folder ($TMPDIR). */
	scratch?: string;
	/**
	 * The run's branch namespace (`swarm/<run-id>/`): the only branches a member may create, move or
	 * push to. Unset for a member without a worktree of its own, which gets no git rules.
	 */
	refs?: string;
	/** The member's own branch; unset for a read-only member, whose checkout stays detached. */
	own?: string;
	/** The run's team branch, `swarm/<run-id>/main`. */
	team?: string;
	env?: NodeJS.ProcessEnv;
	/** Whether `name` is a local branch (refs/heads/<name>). Defaults to asking git in `cwd`. */
	isBranch?: (name: string) => boolean;
}

/** One simple command: its words (quotes removed) and the files its redirections write. */
interface Simple {
	words: Word[];
	writes: Word[];
}

/** A word after quote removal. `dynamic`: it has a command substitution or a variable not expanded. */
interface Word {
	text: string;
	dynamic: boolean;
}

const SEPARATORS = new Set(["&&", "||", ";", "|", "&", "\n", "(", ")", "|&", ";;"]);

/**
 * Split a bash command into simple commands. Handles quotes, escapes, comments, redirections,
 * here-documents (skipped), and `$(...)` / backticks (their inner commands are returned too, in
 * `nested`). Variables are expanded from `vars` when known; others leave the word dynamic.
 */
export function parseBash(src: string, vars: Record<string, string | undefined> = {}): Simple[] {
	const out: Simple[] = [];
	let cur: Simple = { words: [], writes: [] };
	let i = 0;
	const heredocs: string[] = [];
	let pendingWrite = false;
	let pendingSkip = false;
	let pendingHeredoc: "" | "<<" | "<<-" = "";
	const flush = () => {
		if (cur.words.length || cur.writes.length) out.push(cur);
		cur = { words: [], writes: [] };
		// A redirection with no word before an operator: `<(cmd)` and `>(cmd)` are process substitutions.
		pendingWrite = false;
		pendingSkip = false;
	};
	const push = (w: Word) => {
		if (pendingHeredoc) {
			heredocs.push(`${pendingHeredoc === "<<-" ? "-" : ""}${w.text}`);
			pendingHeredoc = "";
		} else if (pendingWrite) {
			cur.writes.push(w);
			pendingWrite = false;
		} else if (pendingSkip) pendingSkip = false;
		else cur.words.push(w);
	};
	const expand = (name: string): string | undefined => vars[name];
	// Read the inside of $( ... ) from j (just after the opening paren), returning its end.
	const subst = (j: number): number => {
		let depth = 1;
		let k = j;
		while (k < src.length && depth > 0) {
			const c = src[k]!;
			if (c === "\\") k += 2;
			else if (c === "'") {
				const e = src.indexOf("'", k + 1);
				k = e < 0 ? src.length : e + 1;
			} else {
				if (c === "(") depth++;
				else if (c === ")") depth--;
				k++;
			}
		}
		out.push(...parseBash(src.slice(j, k - 1), vars));
		return k;
	};
	while (i < src.length) {
		const c = src[i]!;
		if (c === "\n") {
			flush();
			i++;
			// Skip the bodies of here-documents that started on the line just ended.
			while (heredocs.length) {
				const tag = heredocs.shift()!;
				const strip = tag.startsWith("-");
				const delim = strip ? tag.slice(1) : tag;
				for (;;) {
					const e = src.indexOf("\n", i);
					const line = src.slice(i, e < 0 ? src.length : e);
					i = e < 0 ? src.length : e + 1;
					if ((strip ? line.replace(/^\t+/, "") : line) === delim || e < 0) break;
				}
			}
			continue;
		}
		if (c === " " || c === "\t") {
			i++;
			continue;
		}
		if (c === "#") {
			const e = src.indexOf("\n", i);
			i = e < 0 ? src.length : e;
			continue;
		}
		// Operators and redirections.
		const two = src.slice(i, i + 2);
		const three = src.slice(i, i + 3);
		if (three === "<<<") {
			pendingSkip = true;
			i += 3;
			continue;
		}
		if (three === "<<-" || two === "<<") {
			pendingHeredoc = three === "<<-" ? "<<-" : "<<";
			i += pendingHeredoc.length;
			continue;
		}
		if (two === "&&" || two === "||" || two === ";;" || two === "|&") {
			flush();
			i += 2;
			continue;
		}
		const fd = /^(\d*|&)(>>?|>\||<>?)(&)?/.exec(src.slice(i));
		if (fd && (fd[1] === "" || fd[1] === "&" || /^\d+$/.test(fd[1]!)) && (fd[1] !== "" || c === ">" || c === "<")) {
			i += fd[0].length;
			if (fd[3]) {
				// >&2, 2>&1, <&0: a descriptor, not a file.
				pendingSkip = true;
				continue;
			}
			if (fd[2]!.startsWith(">")) pendingWrite = true;
			else pendingSkip = true;
			continue;
		}
		if (SEPARATORS.has(c)) {
			flush();
			i++;
			continue;
		}
		// A word.
		let text = "";
		let dynamic = false;
		while (i < src.length) {
			const ch = src[i]!;
			if (" \t\n;&|()<>".includes(ch)) break;
			if (ch === "\\") {
				if (src[i + 1] === "\n") i += 2;
				else {
					text += src[i + 1] ?? "";
					i += 2;
				}
			} else if (ch === "'") {
				const e = src.indexOf("'", i + 1);
				text += src.slice(i + 1, e < 0 ? src.length : e);
				i = e < 0 ? src.length : e + 1;
			} else if (ch === '"') {
				i++;
				while (i < src.length && src[i] !== '"') {
					const d = src[i]!;
					if (d === "\\" && i + 1 < src.length && '$`"\\\n'.includes(src[i + 1]!)) {
						text += src[i + 1];
						i += 2;
					} else if (d === "$" && src[i + 1] === "(") {
						i = subst(i + 2);
						dynamic = true;
					} else if (d === "`") {
						const e = src.indexOf("`", i + 1);
						out.push(...parseBash(src.slice(i + 1, e < 0 ? src.length : e), vars));
						i = e < 0 ? src.length : e + 1;
						dynamic = true;
					} else if (d === "$") {
						const m = /^\$(?:\{(\w+)\}|(\w+))/.exec(src.slice(i));
						const v = m ? expand(m[1] ?? m[2]!) : undefined;
						if (m && v !== undefined) text += v;
						else {
							text += m ? m[0] : "$";
							if (m) dynamic = true;
						}
						i += m ? m[0].length : 1;
					} else {
						text += d;
						i++;
					}
				}
				i++;
			} else if (ch === "$" && src[i + 1] === "(") {
				i = subst(i + 2);
				dynamic = true;
			} else if (ch === "`") {
				const e = src.indexOf("`", i + 1);
				out.push(...parseBash(src.slice(i + 1, e < 0 ? src.length : e), vars));
				i = e < 0 ? src.length : e + 1;
				dynamic = true;
			} else if (ch === "$") {
				const m = /^\$(?:\{(\w+)\}|(\w+))/.exec(src.slice(i));
				const v = m ? expand(m[1] ?? m[2]!) : undefined;
				if (m && v !== undefined) text += v;
				else {
					text += m ? m[0] : "$";
					if (m) dynamic = true;
				}
				i += m ? m[0].length : 1;
			} else {
				text += ch;
				i++;
			}
		}
		push({ text, dynamic });
	}
	flush();
	return out;
}

/** Devices a command may write to wherever it runs. */
const DEVICES = /^\/dev\/(null|stdout|stderr|tty|fd\/\d+)$/;

/** Wrappers that run the rest of their words as a command. */
const WRAPPERS = new Set(["command", "builtin", "exec", "nohup", "time", "nice", "sudo", "doas", "stdbuf"]);
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);
/** Commands whose every operand is a file they change. */
const CHANGES_ALL = new Set(["rm", "rmdir", "mkdir", "touch", "truncate", "shred", "unlink"]);
/** Commands whose last operand (or -t DIR) is the file or folder they write. */
const CHANGES_LAST = new Set(["cp", "ln", "install", "rsync"]);
/** Git's own variables that say which repository and checkout it works on. */
const GIT_PIN = /^(GIT_DIR|GIT_WORK_TREE|GIT_COMMON_DIR|GIT_INDEX_FILE|GIT_OBJECT_DIRECTORY)$/;

const operands = (words: Word[]) => {
	const out: Word[] = [];
	let opts = true;
	for (const w of words) {
		if (opts && w.text === "--") opts = false;
		else if (opts && w.text.startsWith("-") && w.text !== "-") continue;
		else out.push(w);
	}
	return out;
};

/**
 * Why a member's bash command is refused, or undefined when the guard sees nothing wrong. It
 * refuses: changing folder (cd, pushd, git -C) out of the workspace and scratch folder; writing
 * files outside them (redirections, tee, cp, mv, rm, mkdir, touch and the like); overriding where
 * git works (GIT_DIR, --git-dir, --work-tree); and, for a member with a worktree, git commands that
 * check out another branch, move or delete a branch outside the run's namespace, push or fetch
 * into one, write git config, use the stash (shared with the user's checkout), or change worktrees.
 */
export function bashRefusal(command: string, ctx: GuardContext): string | undefined {
	const env = ctx.env ?? process.env;
	const home = env.HOME ?? homedir();
	const roots = [ctx.cwd, ...(ctx.scratch ? [ctx.scratch] : [])].map((r) => landsAt(r) ?? r);
	const where = ctx.scratch
		? `your workspace (${ctx.cwd}) or your scratch folder ($TMPDIR, ${ctx.scratch})`
		: `your workspace (${ctx.cwd})`;
	const isBranch =
		ctx.isBranch ??
		((name: string) => {
			try {
				execFileSync("git", ["show-ref", "--verify", "--quiet", `refs/heads/${name}`], {
					cwd: ctx.cwd,
					env,
					stdio: "ignore",
				});
				return true;
			} catch {
				return false;
			}
		});
	let at: string | undefined = ctx.cwd;
	const vars = () => ({
		HOME: home,
		TMPDIR: env.TMPDIR,
		TMP: env.TMP,
		TEMP: env.TEMP,
		PI_SWARM_SCRATCH: env.PI_SWARM_SCRATCH,
		PWD: at,
	});
	/** The absolute path a word names, or undefined when it cannot be told (a variable, `cd -`). */
	const pathOf = (w: Word): string | undefined => {
		if (w.dynamic) return undefined;
		let p = w.text;
		if (p === "~") p = home;
		else if (p.startsWith("~/")) p = home + p.slice(1);
		else if (p.startsWith("~")) return undefined;
		if (isAbsolute(p)) return resolve(p);
		return at === undefined ? undefined : resolve(at, p);
	};
	const allowed = (abs: string) => {
		if (DEVICES.test(abs)) return true;
		const real = landsAt(abs);
		return real !== undefined && roots.some((r) => inside(r, real));
	};
	const writeRefusal = (w: Word, what: string): string | undefined => {
		const abs = pathOf(w);
		if (abs === undefined || allowed(abs)) return undefined;
		return `Refused: ${what} ${w.text} is outside ${where}. Write files only there: put temporary files in $TMPDIR, not /tmp, and name project files by their path relative to your workspace.`;
	};

	const check = (src: string): string | undefined => {
		for (const s of parseBash(src, vars())) {
			const why = checkSimple(s);
			if (why) return why;
		}
		return undefined;
	};

	const checkSimple = (s: Simple): string | undefined => {
		for (const w of s.writes) {
			const why = writeRefusal(w, "writing to");
			if (why) return why;
		}
		let words = s.words;
		// Leading assignments, then wrappers such as env and command.
		for (;;) {
			const w = words[0];
			if (!w) return undefined;
			const assign = /^(\w+)=/.exec(w.text);
			if (assign) {
				if (GIT_PIN.test(assign[1]!)) return pinRefusal();
				words = words.slice(1);
				continue;
			}
			if (w.text === "env") {
				let k = 1;
				while (k < words.length && (words[k]!.text.startsWith("-") || /^\w+=/.test(words[k]!.text))) {
					const t = words[k]!.text;
					if (/^\w+=/.test(t) && GIT_PIN.test(t.split("=")[0]!)) return pinRefusal();
					if ((t === "-u" || t === "--unset") && GIT_PIN.test(words[k + 1]?.text ?? "")) return pinRefusal();
					k += t === "-u" || t === "-C" || t === "--unset" || t === "--chdir" ? 2 : 1;
				}
				words = words.slice(k);
				continue;
			}
			if (w.text === "timeout") {
				let k = 1;
				while (k < words.length && words[k]!.text.startsWith("-")) k++;
				words = words.slice(k + 1);
				continue;
			}
			if (WRAPPERS.has(w.text)) {
				words = words.slice(1);
				while (words[0]?.text.startsWith("-")) words = words.slice(1);
				continue;
			}
			break;
		}
		const name = words[0]!.text.replace(/^.*\//, "");
		const args = words.slice(1);
		if ((name === "unset" || name === "export") && args.some((a) => GIT_PIN.test(a.text.split("=")[0]!)))
			return pinRefusal();
		if (SHELLS.has(name) || name === "eval") {
			const k = args.findIndex((a) => a.text === "-c" || /^-\w*c$/.test(a.text));
			const script = name === "eval" ? args.map((a) => a.text).join(" ") : k >= 0 ? args[k + 1]?.text : undefined;
			return script === undefined ? undefined : check(script);
		}
		if (name === "cd" || name === "pushd") {
			const target = operands(args)[0];
			if (target?.text === "-") {
				at = undefined;
				return undefined;
			}
			const abs = target ? pathOf(target) : home;
			if (abs === undefined) {
				at = undefined;
				return undefined;
			}
			if (!allowed(abs))
				return `Refused: cd ${target?.text ?? ""} leaves ${where}. Run every command there; to read files elsewhere, name them by path (cat <path>), and to see another commit use git show <sha>:<file> or git checkout --detach <sha> in your own workspace.`.replace(
					"cd  ",
					"cd ",
				);
			at = abs;
			return undefined;
		}
		if (name === "popd") {
			at = undefined;
			return undefined;
		}
		if (name === "tee") {
			for (const w of operands(args)) {
				const why = writeRefusal(w, "writing to");
				if (why) return why;
			}
			return undefined;
		}
		if (CHANGES_ALL.has(name)) {
			for (const w of operands(args)) {
				const why = writeRefusal(w, `${name}`);
				if (why) return why;
			}
			return undefined;
		}
		if (name === "mv") {
			const t = args.findIndex((a) => a.text === "-t" || a.text === "--target-directory");
			for (const w of [...operands(args), ...(t >= 0 && args[t + 1] ? [args[t + 1]!] : [])]) {
				const why = writeRefusal(w, "mv");
				if (why) return why;
			}
			return undefined;
		}
		if (CHANGES_LAST.has(name)) {
			const t = args.findIndex((a) => a.text === "-t" || a.text === "--target-directory");
			const dest = t >= 0 ? args[t + 1] : operands(args).at(-1);
			return dest ? writeRefusal(dest, name) : undefined;
		}
		if (name === "git") return gitRefusal(args);
		return undefined;
	};

	const pinRefusal = () =>
		`Refused: git is pinned to your own checkout (${ctx.cwd}) for this run; do not override GIT_DIR, GIT_WORK_TREE, --git-dir or --work-tree. Run git in your workspace.`;

	const inRun = (ref: string) => {
		const b = ref.replace(/^\+/, "").replace(/^refs\/heads\//, "");
		return ctx.refs !== undefined && b.startsWith(ctx.refs) && b.length > ctx.refs.length;
	};
	const branchRule = () =>
		ctx.own ? `Stay on your branch ${ctx.own}` : "Keep your checkout detached: you check commits, you do not commit";
	const lookRule = "to look at another commit use git show <sha>:<file>, or git checkout --detach <sha>";

	const gitRefusal = (all: Word[]): string | undefined => {
		// Global options before the subcommand.
		let k = 0;
		const cfg: string[] = [];
		while (k < all.length && all[k]!.text.startsWith("-")) {
			const t = all[k]!.text;
			if (t === "-C") {
				const abs = all[k + 1] ? pathOf(all[k + 1]!) : undefined;
				if (abs !== undefined && !allowed(abs))
					return `Refused: git -C ${all[k + 1]!.text} is outside ${where}. Git works only on your own checkout in this run: read other commits with git show <ref>:<file> or git log <ref>.`;
				k += 2;
			} else if (t === "-c") {
				cfg.push(all[k + 1]?.text ?? "");
				k += 2;
			} else if (/^--(git-dir|work-tree)(=|$)/.test(t)) return pinRefusal();
			else if (t === "--namespace" || t === "--exec-path" || t === "--config-env") k += t.includes("=") ? 1 : 2;
			else k++;
		}
		const sub = all[k]?.text;
		const args = all.slice(k + 1);
		if (!sub || ctx.refs === undefined) return undefined;
		const ops = operands(args).map((w) => w.text);
		const has = (...flags: string[]) => args.some((a) => flags.includes(a.text));

		if (sub === "checkout" || sub === "switch") {
			const dd = args.findIndex((a) => a.text === "--");
			const before = dd >= 0 ? args.slice(0, dd) : args;
			// Restoring files (`git checkout [<tree-ish>] -- <paths>`) leaves HEAD where it is.
			if (sub === "checkout" && dd >= 0) return undefined;
			if (before.some((a) => a.text === "--detach" || (sub === "switch" && a.text === "-d"))) return undefined;
			const create = before.findIndex((a) => ["-b", "-B", "-c", "-C", "--orphan"].includes(a.text));
			if (create >= 0) {
				const name = before[create + 1]?.text ?? "";
				return inRun(name)
					? undefined
					: `Refused: git ${sub} would make a branch ${name} outside this run's namespace (${ctx.refs}). ${branchRule()}; ${lookRule}.`;
			}
			const target = operands(before)[0]?.text;
			if (!target || target === ctx.own || target === "-")
				return target === "-" ? branchSwitch(sub, target) : undefined;
			if (sub === "switch" || isBranch(target.replace(/^refs\/heads\//, ""))) return branchSwitch(sub, target);
			return undefined;
		}
		if (sub === "branch") {
			const listing = has("--list", "-l", "-a", "-r", "--all", "--remotes", "--show-current");
			const valued = new Set([
				"--contains",
				"--no-contains",
				"--merged",
				"--no-merged",
				"--points-at",
				"--format",
				"--sort",
			]);
			const names: string[] = [];
			for (let j = 0; j < args.length; j++) {
				const t = args[j]!.text;
				if (valued.has(t)) j++;
				else if (!t.startsWith("-")) names.push(t);
			}
			const changes = has(
				"-f",
				"--force",
				"-m",
				"-M",
				"-c",
				"-C",
				"-d",
				"-D",
				"--delete",
				"--move",
				"--copy",
				"-u",
				"--set-upstream-to",
				"--unset-upstream",
				"--edit-description",
			);
			if (!changes && (listing || names.length === 0)) return undefined;
			// Deleting, renaming or copying names only branches; otherwise a second name is the start point.
			const named = has("-d", "-D", "--delete", "-m", "-M", "--move", "-c", "-C", "--copy") ? names : names.slice(0, 1);
			const bad = named.filter((n) => !inRun(n));
			if (bad.length || (changes && names.length === 0))
				return `Refused: git branch may create, move or delete only this run's branches (${ctx.refs}…); ${bad.join(", ") || "the current branch"} is not one of them. ${branchRule()}.`;
			return undefined;
		}
		if (sub === "update-ref" || sub === "symbolic-ref") {
			const refs = ops.filter((o) => o.startsWith("refs/") || o === "HEAD");
			if (sub === "symbolic-ref" && ops.length < 2 && !has("-d", "--delete")) return undefined;
			const bad = sub === "symbolic-ref" ? ops.slice(0, 1) : refs.slice(0, 1).filter((r) => !inRun(r));
			return bad.length
				? `Refused: git ${sub} may change only this run's branches (refs/heads/${ctx.refs}…), not ${bad[0]}. ${branchRule()}.`
				: undefined;
		}
		if (sub === "push" || sub === "fetch") {
			if (has("--all", "--mirror", "--branches", "--prune", "--prune-tags"))
				return `Refused: git ${sub} with --all, --mirror or --prune changes branches outside this run. Name the branch: git push . HEAD:${ctx.team ?? `${ctx.refs}main`}.`;
			const specs = ops.slice(1);
			for (const spec of specs) {
				if (sub === "fetch" && !spec.includes(":")) continue;
				const dst = spec.includes(":") ? spec.slice(spec.lastIndexOf(":") + 1) : spec;
				if (!dst || dst === "HEAD" || dst.startsWith("refs/tags/") || dst.startsWith("refs/remotes/")) continue;
				if (sub === "push" && !spec.includes(":") && /^[0-9a-f]{7,40}$/.test(dst)) continue;
				if (!inRun(dst) || (has("--delete", "-d") && dst === ctx.team))
					return `Refused: git ${sub} would update ${dst}, which is not one of this run's branches (${ctx.refs}…). Land work with git push . HEAD:${ctx.team ?? `${ctx.refs}main`}; if the push is refused, rebase and try again, or ask on the board.`;
			}
			return undefined;
		}
		if (sub === "config") {
			const reads = has(
				"--get",
				"--get-all",
				"--get-regexp",
				"--get-urlmatch",
				"--list",
				"-l",
				"--show-origin",
				"--show-scope",
				"--name-only",
			);
			const writes = has(
				"--unset",
				"--unset-all",
				"--add",
				"--replace-all",
				"--remove-section",
				"--rename-section",
				"--edit",
				"-e",
			);
			const verb = ops[0];
			if (verb === "get" || verb === "list") return undefined;
			if (!writes && (reads || ops.length <= 1)) return undefined;
			return "Refused: git config would change the repository's settings, which the user's checkout shares. Leave git's settings as they are; if a push is refused, rebase and try again, or ask on the board.";
		}
		if (sub === "stash") {
			const verb = ops[0];
			if (verb === "list" || verb === "show") return undefined;
			return "Refused: the git stash is shared with the user's checkout. Commit work in progress on your own branch instead.";
		}
		if (sub === "worktree") {
			const verb = ops[0];
			if (verb === undefined || verb === "list") return undefined;
			return `Refused: git worktree ${verb} changes the run's checkouts. Work in your own workspace; ${lookRule}.`;
		}
		return undefined;
	};

	const branchSwitch = (sub: string, target: string) =>
		`Refused: git ${sub} ${target} would move your checkout off ${ctx.own ? `your branch ${ctx.own}` : "its detached commit"}. ${branchRule()}; ${lookRule}.${target.replace(/^refs\/heads\//, "") === ctx.team ? team() : ""}`;
	const team = () => ` Never check out ${ctx.team}: a checked-out branch refuses everyone's pushes.`;

	return check(command);
}
