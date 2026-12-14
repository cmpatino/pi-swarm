// The bash guardrail, on commands Qwen3.5-9B members ran in two real runs of the README's
// word-count example (paths adapted), and on what each rule must still allow.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { bashRefusal, type GuardContext, parseBash } from "../src/guard.ts";
import { loadPrompts } from "../src/prompts.ts";

const root = mkdtempSync(join(tmpdir(), "swarm-guard-"));
const run = "wordcount-tool-20261213-193309-1b13";
const runDir = join(root, ".pi", "swarms", run);
const ws = join(runDir, "worktrees", "worker-2");
const scratch = join(runDir, "scratch", "worker-2");
const verifierWs = join(runDir, "worktrees", "verifier");
for (const d of [ws, scratch, verifierWs, join(runDir, "worktrees", "worker-1")]) mkdirSync(d, { recursive: true });
symlinkSync(root, join(ws, "up"));

const team = `swarm/${run}/main`;
const branches = new Set(["main", team, `swarm/${run}/worker-1`, `swarm/${run}/worker-2`]);
const worker: GuardContext = {
	cwd: ws,
	scratch,
	refs: `swarm/${run}/`,
	own: `swarm/${run}/worker-2`,
	team,
	env: { HOME: join(root, "home"), TMPDIR: scratch, PI_SWARM_SCRATCH: scratch },
	isBranch: (b) => branches.has(b),
};
const verifier: GuardContext = { ...worker, cwd: verifierWs, own: undefined };
const refused = (cmd: string, ctx = worker) => bashRefusal(cmd, ctx);

describe("parseBash", () => {
	it("splits commands, removes quotes and finds what redirections write", () => {
		const cmds = parseBash(`cd "a b" && echo 'x > y' > out.txt 2>&1; cat <<'EOF' > f\ncd /\nEOF\ngit status`);
		expect(cmds.map((c) => c.words.map((w) => w.text))).toEqual([
			["cd", "a b"],
			["echo", "x > y"],
			["cat"],
			["git", "status"],
		]);
		expect(cmds[1]!.writes.map((w) => w.text)).toEqual(["out.txt"]);
		expect(cmds[2]!.writes.map((w) => w.text)).toEqual(["f"]);
	});

	it("reads inside command substitutions and expands known variables", () => {
		const cmds = parseBash('echo "$(cd /x && pwd)" > "$TMPDIR/a"', { TMPDIR: "/s" });
		expect(cmds.map((c) => c.words[0]?.text)).toEqual(["cd", "pwd", "echo"]);
		expect(cmds.at(-1)!.writes[0]).toEqual({ text: "/s/a", dynamic: false });
	});
});

describe("bashRefusal: what the recorded runs did", () => {
	it("refuses leaving the workspace for the user's checkout", () => {
		expect(refused(`cd ${root} && git checkout -b temp-main ce1af49`)).toMatch(/Refused: cd .* leaves your workspace/);
		expect(refused(`cd ${root} && git switch --detach && git log --oneline -5`)).toMatch(/leaves your workspace/);
		expect(refused(`cd ${root} && python3 -m unittest -v test_wordcount`)).toMatch(/leaves your workspace/);
		expect(refused(`cd ${root} && rm -f test_wordcount.py wordcount.py && git status`)).toMatch(/leaves/);
		// Another member's worktree is not this member's either.
		expect(refused(`cd ${join(runDir, "worktrees", "worker-1")} && git checkout --detach`)).toMatch(/leaves/);
		// A symbolic link inside the workspace does not make the user's checkout part of it.
		expect(refused("cd up && git status")).toMatch(/leaves/);
		expect(refused("cd")).toMatch(/leaves/);
	});

	it("refuses temporary files in /tmp and copies into the user's checkout", () => {
		expect(refused('echo -e "hello world\\nthis" > /tmp/test.txt && python3 wordcount.py /tmp/test.txt')).toMatch(
			/writing to \/tmp\/test.txt is outside .* put temporary files in \$TMPDIR/,
		);
		expect(refused(`bash -c 'echo "hello world" > /var/tmp/t1.txt'`)).toMatch(/\/var\/tmp\/t1.txt is outside/);
		expect(refused("mkdir -p /tmp/test_temp && mv test_wordcount.py /tmp/test_temp/")).toMatch(/mkdir \/tmp/);
		expect(refused(`cp ${join(runDir, "worktrees", "worker-1", "wordcount.py")} ${root}/test_wordcount.py`)).toMatch(
			/cp .*test_wordcount.py is outside/,
		);
		expect(refused(`git show 5c6cc80:test_wordcount.py > ${root}/test_wordcount.py`)).toMatch(/outside/);
	});

	it("refuses checking out a branch that is not the member's own, the team branch above all", () => {
		expect(refused(`git checkout ${team}`, verifier)).toMatch(
			/put your detached checkout on a branch.*run git checkout --detach swarm\/.*\/main .*Never check out swarm\/.*\/main/,
		);
		expect(refused("git checkout main")).toMatch(/Stay on your branch swarm\/.*\/worker-2/);
		expect(refused(`git switch ${team}`)).toMatch(/Refused/);
		expect(refused("git checkout -b temp-main ce1af49")).toMatch(/temp-main is not one of this run's branches/);
	});

	it("refuses changing git's settings and pushing to a branch outside the run", () => {
		expect(refused(`git config receive.denyCurrentBranch ignore && git push . HEAD:${team}`)).toMatch(/git config/);
		expect(refused("git config --unset receive.denyCurrentBranch")).toMatch(/git config/);
		expect(refused("git push . HEAD:main")).toMatch(/would update main/);
		expect(refused("git push origin HEAD:refs/heads/main")).toMatch(/would update refs\/heads\/main/);
		expect(refused("git fetch . HEAD:main")).toMatch(/would update main/);
		expect(refused("git branch -f main HEAD")).toMatch(/change main, which is not one of this run's branches/);
		expect(refused("git branch -D temp-main")).toMatch(/temp-main/);
		expect(refused("git update-ref refs/heads/main HEAD")).toMatch(/change main, which is not one of this run/);
		expect(refused("git stash")).toMatch(/stash is shared/);
		expect(refused("git worktree remove ../worker-1")).toMatch(/git worktree remove/);
	});

	it("refuses overriding where git works", () => {
		expect(refused(`GIT_DIR=${root}/.git git checkout main`)).toMatch(/pinned/);
		expect(refused(`git --git-dir=${root}/.git status`)).toMatch(/pinned/);
		expect(refused(`git --work-tree ${root} status`)).toMatch(/pinned/);
		expect(refused("unset GIT_DIR GIT_WORK_TREE; git status")).toMatch(/pinned/);
		expect(refused(`env -u GIT_DIR git -C ${root} status`)).toMatch(/pinned/);
		expect(refused(`git -C ${root} switch --detach`)).toMatch(/git -C .* is outside/);
	});
});

describe("bashRefusal: what members still do", () => {
	it("allows the landing flow, tests and reads in the workspace", () => {
		for (const cmd of [
			"git log --oneline -5 && git status && ls -la",
			"git add wordcount.py && git commit -m 'wordcount.py: count(text) and CLI'",
			`git rebase ${team} && git push . HEAD:${team}`,
			`git push -q . HEAD:refs/heads/${team}`,
			"python3 -m unittest -v test_wordcount.py 2>&1 | head -20",
			"echo x > out.txt && cat out.txt > /dev/null 2>&1",
			`echo x > "$TMPDIR/t.txt" && python3 wordcount.py $TMPDIR/t.txt`,
			`printf 'a\\n' > ${scratch}/t.txt && mkdir -p sub/dir && touch sub/dir/a`,
			"cd sub && cd .. && rm -f sub/dir/a",
			`cd ${scratch} && echo hi > x`,
			`cat ${join(runDir, "worktrees", "worker-1", "wordcount.py")} && ls -la ${root}`,
			"git show HEAD~1:wordcount.py | head",
			"git branch -a && git branch --show-current && git branch --contains HEAD",
			`git branch ${`swarm/${run}/worker-2-fix`} && git branch -D ${`swarm/${run}/worker-2-fix`}`,
			"git checkout -- wordcount.py && git checkout HEAD~1 -- test_wordcount.py",
			`git checkout ${team} -- wordcount.py`,
			`git checkout swarm/${run}/worker-2`,
			"git config --get user.name && git config user.email && git config -l",
			"git stash list",
			"git worktree list",
			"git reset --hard HEAD~1",
			`git -C ${ws} status`,
			"cat <<'EOF' > notes.md\ncd /\ngit checkout main\nEOF",
			"python3 -c 'import sys; print(sys.argv)' '> /tmp/x'",
		]) {
			expect(refused(cmd), cmd).toBeUndefined();
		}
	});

	it("lets the verifier check out any commit detached", () => {
		expect(refused("git checkout --detach da32a02", verifier)).toBeUndefined();
		expect(refused(`git switch --detach ${team}`, verifier)).toBeUndefined();
		// A SHA is not a branch: git checks it out detached.
		expect(refused("git checkout da32a02", verifier)).toBeUndefined();
	});

	it("gives a member without a worktree (subfolder or shared) no git rules, only the folder ones", () => {
		const folder: GuardContext = { cwd: ws, scratch, env: worker.env, isBranch: worker.isBranch };
		expect(refused("git checkout main && git config a.b c", folder)).toBeUndefined();
		expect(refused(`cd ${root}`, folder)).toMatch(/leaves/);
		expect(refused("echo x > /tmp/x", folder)).toMatch(/outside/);
	});
});

describe("bashRefusal: branches only their owner may move", () => {
	const teammate = `swarm/${run}/worker-1`;
	const own = `swarm/${run}/worker-2`;
	// The controller passes every member's own branch; a branch a member made itself is not one.
	const listed: GuardContext = {
		...worker,
		branches: [teammate, own],
		isBranch: (b) => branches.has(b) || b === `${own}-fix`,
	};
	const listedVerifier: GuardContext = { ...listed, cwd: verifierWs, own: undefined };

	it("refuses the verifier every form that puts its checkout on a branch, or creates or resets one", () => {
		for (const cmd of [
			`git checkout -b ${team}`,
			`git checkout -B ${team} HEAD`,
			`git switch -c ${team}`,
			`git switch -C ${team}`,
			`git checkout -B ${teammate}`,
			`git switch -C ${teammate} ${team}`,
			`git checkout -b swarm/${run}/verify`,
			`git checkout ${teammate}`,
			"git checkout -",
			"git checkout --track origin/main",
		]) {
			expect(refused(cmd, listedVerifier), cmd).toMatch(/Keep your checkout detached/);
		}
		for (const cmd of [
			`git branch -f ${team} HEAD~1`,
			`git branch -f ${teammate} HEAD`,
			`git branch -D ${team}`,
			`git branch -m ${team} x`,
			`git update-ref refs/heads/${team} HEAD`,
			`git update-ref refs/heads/${teammate} HEAD`,
		]) {
			expect(refused(cmd, listedVerifier), cmd).toMatch(/Refused: git (branch|update-ref) would change swarm\//);
		}
		expect(refused(`git push . HEAD:${team}`, listedVerifier)).toMatch(/you do not land them/);
	});

	it("refuses a worker attaching to, resetting or deleting the team branch or a teammate's", () => {
		for (const [cmd, why] of [
			[`git checkout -B ${team}`, /move your checkout off your branch .*Never check out swarm\/.*\/main/],
			[`git checkout -b ${teammate}`, /move your checkout off your branch/],
			[`git switch -C ${teammate} HEAD`, /move your checkout off your branch/],
			[`git rebase ${team} ${teammate}`, /move your checkout off your branch/],
			[`git branch -f ${team} HEAD`, /change swarm\/.*\/main, which is the team branch/],
			[`git branch -f ${teammate} HEAD`, /a teammate's branch/],
			[`git branch -D ${teammate}`, /a teammate's branch/],
			[`git branch -m ${own}-old`, /Stay on your branch/],
			[`git update-ref refs/heads/${team} HEAD~1`, /the team branch/],
			[`git push . +HEAD:${team}`, /force, delete or rewrite/],
			[`git push -f . HEAD:${team}`, /force, delete or rewrite/],
			[`git push --force-with-lease . HEAD:${team}`, /force, delete or rewrite/],
			[`git push . :${team}`, /force, delete or rewrite/],
			[`git push --delete . ${team}`, /force, delete or rewrite/],
			[`git push . HEAD:${teammate}`, /a teammate's branch/],
		] as const) {
			expect(refused(cmd, listed), cmd).toMatch(why);
		}
	});

	it("still lets a worker land, rebase, reset its own branch and use branches it made", () => {
		for (const cmd of [
			`git rebase ${team} && git push . HEAD:${team}`,
			`git push . HEAD:${own}`,
			`git checkout -B ${own} ${team}`,
			`git branch -f ${own}-fix HEAD && git branch -D ${own}-fix`,
			`git branch ${own}-try ${team}`,
			`git push . HEAD:refs/heads/${own}-fix`,
			"git reset --hard HEAD~1",
		]) {
			expect(refused(cmd, listed), cmd).toBeUndefined();
		}
		expect(refused(`git checkout --detach ${team} && git reset --hard ${team}`, listedVerifier)).toBeUndefined();
	});
});

describe("bashRefusal: the shared config", () => {
	it("refuses what the verifier ran in a real run, and every other remote or upstream change", () => {
		// Recorded (Qwen3.5-9B, 4c2df31): it wrote a [remote "main"] section into the user's .git/config.
		expect(
			refused(
				`git remote add main ../worktrees/worker-2/swarm/${run}/main.git 2>/dev/null; git push main HEAD; git rebase ${team} && git push`,
				verifier,
			),
		).toMatch(/git remote add writes the repository's config, which the user's checkout shares/);
		expect(refused("git checkout -b verify-branch && git push -u origin verify-branch", verifier)).toMatch(
			/Keep your checkout detached.*git checkout --detach swarm\/.*\/main/,
		);
		for (const cmd of [
			"git remote set-url origin ../x.git",
			"git remote rename origin upstream",
			"git remote remove origin",
			"git remote rm origin",
			"git remote prune origin",
			"git branch --set-upstream-to=origin/main",
			`git branch --set-upstream-to origin/main swarm/${run}/worker-2`,
			"git branch -u origin/main",
			"git branch --unset-upstream",
			`git push -u . HEAD:swarm/${run}/worker-2`,
			`git push --set-upstream origin swarm/${run}/worker-2`,
			"git pull --set-upstream origin main",
			"git submodule init",
			"git submodule update --init --recursive",
			"git submodule sync",
			"git sparse-checkout set src",
			"git config --local core.hooksPath x",
			"git config set user.name x",
		]) {
			expect(refused(cmd), cmd).toMatch(/writes the repository's config/);
		}
	});

	it("allows reading remotes, upstreams and submodules", () => {
		for (const cmd of [
			"git remote -v",
			"git remote",
			"git remote show origin",
			"git remote get-url origin",
			"git branch -vv",
			"git submodule status",
			"git submodule update",
			"git config --get remote.origin.url",
		]) {
			expect(refused(cmd), cmd).toBeUndefined();
		}
	});
});

describe("bashRefusal: folders as bash sees them", () => {
	it("resolves $PWD where each command runs, and keeps a subshell's cd to itself", () => {
		for (const cmd of [
			'cd src && touch "$PWD/../fixture"',
			`cd src && touch $PWD/../fixture && cat \${PWD}/../fixture`,
			"cd src && (cd .. && npm test); mkdir ../dist",
			"cd src && bash -c 'cd .. && ls'; mkdir ../dist",
			"(cd src && make) && touch src/out",
			"cd src && echo $(cd .. && pwd) > ../where.txt",
			"if cd src; then touch ../ok; fi",
			"{ cd src; touch ../ok; }",
			// `&` ends a background command; the next one runs in this shell, so its cd counts.
			"npm run build & cd src; touch ../build.log",
			"npm test | tee test.log & cd src; touch ../ok",
		]) {
			expect(refused(cmd), cmd).toBeUndefined();
		}
	});

	it("still refuses writes that land outside after those rules", () => {
		expect(refused('cd src && touch "$PWD/../../x"')).toMatch(/touch \$PWD\/\.\.\/\.\.\/x is outside/);
		expect(refused("(cd src); mkdir ../dist")).toMatch(/mkdir \.\.\/dist is outside/);
		expect(refused("cd src | cat; mkdir ../dist")).toMatch(/mkdir \.\.\/dist is outside/);
		// A background cd runs in a subshell of its own.
		expect(refused("cd src & mkdir ../dist")).toMatch(/mkdir \.\.\/dist is outside/);
	});
});

describe("bashRefusal: the verifier's way to the team's latest commit", () => {
	it("names git checkout --detach <team branch> when it looks for the team branch as a folder", () => {
		// Recorded (Qwen3.5-9B, 4c2df31): the verifier tried the branch name as a folder under the run's.
		expect(refused(`cd ${join(runDir, "main")} && git log --oneline -5`, verifier)).toMatch(
			new RegExp(
				`leaves your workspace.*run git checkout --detach ${team} in your workspace: ${team} is a branch, not a folder`,
			),
		);
		expect(refused(`cd ${root}`)).not.toMatch(/is a branch, not a folder/);
	});
});

describe("bashRefusal: repositories nested in the workspace", () => {
	it("leaves git in a submodule or a test's own repository to that repository", () => {
		mkdirSync(join(ws, "vendor", "lib"), { recursive: true });
		writeFileSync(join(ws, "vendor", "lib", ".git"), "gitdir: ../../.git/modules/lib\n");
		mkdirSync(join(scratch, "fixture", ".git"), { recursive: true });
		for (const cmd of [
			"cd vendor/lib && git checkout main && git branch -f main HEAD",
			"git -C vendor/lib checkout -b topic",
			"cd vendor/lib && git remote -v && git config core.x y",
			`cd ${scratch}/fixture && git checkout -b feature && git config user.name t`,
		]) {
			expect(refused(cmd), cmd).toBeUndefined();
		}
		// The workspace itself keeps every rule.
		expect(refused("cd vendor && git checkout main")).toMatch(/Stay on your branch/);
		expect(refused("git -C vendor checkout main")).toMatch(/Stay on your branch/);
	});
});

describe("bashRefusal: the no-git verifier's flow, as its prompt describes it", () => {
	it("copies the workers' files into its own folder at their paths and runs them there; it cannot cd into theirs", () => {
		const project = mkdtempSync(join(tmpdir(), "swarm-nogit-"));
		const folders = join(project, ".pi", "swarms", run, "folders");
		const w1 = join(folders, "worker-1");
		const w2 = join(folders, "worker-2");
		// A nested layout: code in src/, tests in test/, config at the top.
		for (const d of [join(folders, "verifier"), join(w1, "src", "wordcount"), join(w2, "test")])
			mkdirSync(d, { recursive: true });
		const own = join(folders, "verifier");
		const folder: GuardContext = { cwd: own, scratch, env: worker.env };
		const role = loadPrompts(project, {}).sections["role: verifier (no git)"]!;
		expect(role).toContain("you cannot cd into theirs");
		expect(role).toContain(
			"and any project or test config they need, into your own folder unchanged and at the same relative paths (`mkdir -p <dir> && cp <their folder>/<dir>/<file> <dir>/` for a file, and `mkdir -p <parent> && cp -r <their folder>/<parent>/<dir> <parent>/` for a whole folder, such as `mkdir -p src && cp -r <their folder>/src/app src/`)",
		);
		// The prompt's flow, with real folders: every step is allowed.
		for (const cmd of [
			`mkdir -p test && cp ${join(w2, "test", "test_wordcount.py")} test/`,
			`cp -r ${join(w1, "src")} .`,
			`mkdir -p src && cp -r ${join(w1, "src", "wordcount")} src/`,
			`cp ${join(w1, "pyproject.toml")} ${join(w2, "pytest.ini")} .`,
			"python3 -m unittest discover -s test -t . -v",
			`printf 'a b\nc d\n' > "$TMPDIR/two-lines.txt" && python3 -m src.wordcount "$TMPDIR/two-lines.txt"`,
			"mkdir -p cases && printf 'a b\n' > cases/one.txt && python3 -m src.wordcount cases/one.txt",
		]) {
			expect(refused(cmd, folder), cmd).toBeUndefined();
		}
		// What the prompt used to say ("in their folder") is refused, and so is copying into theirs.
		expect(refused(`cd ${w1} && python3 -m unittest -v`, folder)).toMatch(/leaves your workspace/);
		expect(refused(`cp test/test_wordcount.py ${join(w1, "test")}/`, folder)).toMatch(/is outside/);
	});

	it("the prompt's copy recipes keep a nested folder at its path", () => {
		const project = mkdtempSync(join(tmpdir(), "swarm-nogit-copy-"));
		const theirs = join(project, "worker-1");
		const own = join(project, "verifier");
		mkdirSync(join(theirs, "src", "wordcount"), { recursive: true });
		mkdirSync(join(theirs, "test"), { recursive: true });
		mkdirSync(own);
		writeFileSync(join(theirs, "src", "wordcount", "__init__.py"), "x\n");
		writeFileSync(join(theirs, "test", "test_wordcount.py"), "t\n");
		const role = loadPrompts(project, {}).sections["role: verifier (no git)"]!;
		// Each recipe in the prompt, with <their folder>, <dir>, <parent> and <file> filled in.
		const recipes = [...role.matchAll(/`(mkdir -p [^`]+)`/g)].map((m) => m[1]!);
		expect(recipes).toHaveLength(3);
		const fill = (r: string, vars: Record<string, string>) =>
			r.replace(/<their folder>|<dir>|<parent>|<file>/g, (k) => vars[k]!);
		const commands = [
			fill(recipes[0]!, { "<their folder>": theirs, "<dir>": "test", "<file>": "test_wordcount.py" }),
			fill(recipes[1]!, { "<their folder>": theirs, "<parent>": "src", "<dir>": "wordcount" }),
			recipes[2]!.replace("<their folder>", theirs).replace("src/app", "src/wordcount"),
		];
		for (const cmd of [...commands, ...commands]) execFileSync("bash", ["-c", cmd], { cwd: own });
		expect(readFileSync(join(own, "src", "wordcount", "__init__.py"), "utf8")).toBe("x\n");
		expect(readFileSync(join(own, "test", "test_wordcount.py"), "utf8")).toBe("t\n");
		// Not flattened to the top of the verifier's folder, and copied twice without nesting.
		expect(existsSync(join(own, "wordcount"))).toBe(false);
		expect(existsSync(join(own, "src", "wordcount", "wordcount"))).toBe(false);
	});
});
